import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { ConnectionHealth, FIRST_RETRY_MS } from "#src/runtime/health.ts";
import { FakeRuntime, type WorkspaceRef } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

describe("ConnectionHealth", () => {
  test("backs off exponentially and caps at the maximum", () => {
    const health = new ConnectionHealth({ intervalMs: 1000, maxBackoffMs: 5000 });
    expect(health.recordFailure("t3", 0)).toEqual({ isLost: true, failures: 1, backoffMs: 1000 });
    expect(health.recordFailure("t3", 1000).backoffMs).toBe(2000);
    expect(health.recordFailure("t3", 3000).backoffMs).toBe(4000);
    expect(health.recordFailure("t3", 7000).backoffMs).toBe(5000);
    expect(health.recordFailure("t3", 12_000).backoffMs).toBe(5000);
  });

  test("the first look after a failure is seconds away, not the routine minute", () => {
    const health = new ConnectionHealth({ intervalMs: 60_000, maxBackoffMs: 300_000 });
    expect(health.recordFailure("t3", 0, "no answer").backoffMs).toBe(FIRST_RETRY_MS);
    expect(health.recordFailure("t3", 2000, "still no answer").backoffMs).toBe(FIRST_RETRY_MS * 2);
    expect(health.state("t3")).toMatchObject({ unhealthySince: 0, reason: "still no answer" });
    health.recordSuccess("t3", 6000);
    expect(health.state("t3")).toMatchObject({ unhealthySince: null, reason: null });
    // A healthy runtime is looked at once a minute, not on every tick.
    expect(health.canProbe("t3", 7000)).toBe(false);
    expect(health.canProbe("t3", 66_000)).toBe(true);
  });

  test("only the first failure of a streak is a transition", () => {
    const health = new ConnectionHealth({ intervalMs: 1000, maxBackoffMs: 5000 });
    expect(health.recordFailure("t3", 0).isLost).toBe(true);
    expect(health.recordFailure("t3", 1000).isLost).toBe(false);
    expect(health.recordSuccess("t3", 2000).recovered).toBe(true);
    expect(health.recordSuccess("t3", 2000).recovered).toBe(false);
  });

  test("a probe waits for the backoff", () => {
    const health = new ConnectionHealth({ intervalMs: 1000, maxBackoffMs: 5000 });
    health.recordFailure("t3", 0);
    expect(health.canProbe("t3", 500)).toBe(false);
    expect(health.canProbe("t3", 1000)).toBe(true);
    expect(health.isUnhealthy("t3")).toBe(true);
  });
});

class FlakyRuntime extends FakeRuntime {
  calls = 0;
  failFor = 2;
  override async listSessions(_workspace: WorkspaceRef) {
    await Promise.resolve();
    this.calls++;
    if (this.calls <= this.failFor) throw new Error("fetch failed");
    return [];
  }
}

describe("runtime health probe", () => {
  test("fails twice, recovers once, pauses dispatch meanwhile", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-health-"));
    const runtime = new FlakyRuntime({ now: () => clock.now() });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      config: {
        ...DEFAULT_CONFIG,
        auth: { autoReauth: false, reauthTimeoutMs: 1000, healthIntervalMs: 1000, maxBackoffMs: 4000 },
      },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "h", rootPath: root }),
      "conductor.registerWorkspace({ name:  h , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);

    // Probe 1 fails: connection lost, dispatch paused.
    expect(await conductor.probeRuntimeHealth(clock.now())).toBe(1);
    expect(await conductor.dispatchReadySteps()).toBe(0);
    // Probe 2 after the first backoff fails again, no second transition audit.
    clock.advance(1000);
    expect(await conductor.probeRuntimeHealth(clock.now())).toBe(1);
    // Probe 3 after the doubled backoff succeeds: reconnected, dispatch resumes.
    clock.advance(2000);
    expect(await conductor.probeRuntimeHealth(clock.now())).toBe(1);
    const audits = checkedRows(
      z.object({ action: z.string() }),
      db
        .query(
          "SELECT action FROM audit_log WHERE action IN ('session.connection_lost','session.reconnected') ORDER BY at",
        )
        .all(),
    ).map((r) => r.action);
    expect(audits).toEqual(["session.connection_lost", "session.reconnected"]);
    expect(await conductor.dispatchReadySteps()).toBe(1);
    expect(runtime.calls).toBe(3);
  });
});
