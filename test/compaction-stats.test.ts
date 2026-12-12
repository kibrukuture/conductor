import { describe, expect, test } from "bun:test";
import { audit } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { projectDir } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

const NOW = 1_700_000_000_000;

function setup() {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  const conductor = new Conductor({
    db,
    clock,
    runtime: new FakeRuntime({ now: () => clock.now() }),
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
    config: DEFAULT_CONFIG,
  });
  return { db, conductor };
}

describe("compaction stats", () => {
  test("an empty window makes no recommendation", () => {
    const { conductor } = setup();
    const stats = conductor.compactionStats(7, NOW);
    expect(stats.compactions).toBe(0);
    expect(stats.recommendation).toBe("keep");
  });

  test("a canary failure argues for a higher threshold", () => {
    const { db, conductor } = setup();
    audit(db, NOW - 1000, "system", "session.compacted", "session", "s1", undefined, {
      tokensBefore: 1000,
      tokensAfter: 400,
    });
    audit(db, NOW - 900, "system", "session.canary_failed", "session", "s1");
    const stats = conductor.compactionStats(7, NOW);
    expect(stats.canaryFailed).toBe(1);
    expect(stats.recommendation).toBe("raise-threshold");
  });

  test("consistent improvement argues for a lower threshold", () => {
    const { db, conductor } = setup();
    for (let n = 0; n < 6; n++) {
      audit(db, NOW - n * 1000, "system", "session.compacted", "session", `s${n}`, undefined, {
        tokensBefore: 1000,
        tokensAfter: 300,
      });
      audit(db, NOW - n * 1000 + 1, "system", "session.canary_passed", "session", `s${n}`);
      audit(db, NOW - n * 1000 + 2, "system", "session.compaction_outcome", "session", `s${n}`, undefined, {
        canaryPassed: true,
        runDurationMs: 100,
        baselineAvgMs: 200,
        improved: true,
      });
    }
    const stats = conductor.compactionStats(7, NOW);
    expect(stats.compactions).toBe(6);
    expect(stats.canaryPassed).toBe(6);
    expect(stats.averageTokenReduction).toBeCloseTo(0.7, 5);
    expect(stats.recommendation).toBe("lower-threshold");
  });

  test("worsening latency argues for a higher threshold", () => {
    const { db, conductor } = setup();
    for (let n = 0; n < 6; n++) {
      audit(db, NOW - n * 1000, "system", "session.compacted", "session", `s${n}`, undefined, {
        tokensBefore: 1000,
        tokensAfter: 900,
      });
      audit(db, NOW - n * 1000 + 1, "system", "session.canary_passed", "session", `s${n}`);
      audit(db, NOW - n * 1000 + 2, "system", "session.compaction_outcome", "session", `s${n}`, undefined, {
        canaryPassed: true,
        runDurationMs: 900,
        baselineAvgMs: 100,
        improved: false,
      });
    }
    expect(conductor.compactionStats(7, NOW).recommendation).toBe("raise-threshold");
  });

  test("entries outside the window are ignored", () => {
    const { db, conductor } = setup();
    audit(db, NOW - 8 * 86_400_000, "system", "session.canary_failed", "session", "old");
    expect(conductor.compactionStats(7, NOW).canaryFailed).toBe(0);
  });
});
