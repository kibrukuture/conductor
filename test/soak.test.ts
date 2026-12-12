import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { projectDir, standInCompliantCheck } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

describe("soak (fast)", () => {
  test("20 plans over bounded ticks leave nothing stuck and the database bounded", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt-soak", "ws");
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "soak",
      workspaceRoot: PROJECT_ROOT,
      config: {
        ...DEFAULT_CONFIG,
        policy: { ...DEFAULT_CONFIG.policy },
        budgets: { workspace: { maxTokens: 1_000_000, maxMinutes: 10_000, maxAttempts: 10_000, maxConcurrent: 4 } },
      },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "s", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  s , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-soak" });
    conductor.attachSession(session.id, "soak");

    const plans = [];
    for (let i = 0; i < 20; i++) {
      plans.push(
        conductor.createPlan({
          sessionId: session.id,
          title: `soak ${i}`,
          goal: "g",
          steps: [
            { key: "s1", title: "one", description: "d", acceptance: [] },
            { key: "s2", title: "two", description: "d", dependsOn: ["s1"], acceptance: [] },
          ],
        }),
      );
    }

    let peakPages = 0;
    let ticks = 0;
    let nextPlan = 0;
    for (; ticks < 800; ticks++) {
      const active = mustExistRow(
        checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'active'").get()),
        "row",
      ).n;
      const nextPlanRow = plans[nextPlan];
      if (active === 0 && nextPlanRow) {
        conductor.submitPlan(nextPlanRow.id);
        nextPlan++;
      }
      await conductor.tick();
      const pages = mustExistRow(
        checkedRow(z.object({ page_count: z.number() }), db.query("PRAGMA page_count").get()),
        "row",
      ).page_count;
      peakPages = Math.max(peakPages, pages);
      const activeAfter = mustExistRow(
        checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'active'").get()),
        "row",
      ).n;
      if (activeAfter === 0 && nextPlan >= plans.length) break;
    }
    expect(ticks).toBeLessThanOrEqual(800);

    const count = (sql: string) => mustExistRow(checkedRow(countRowSchema, db.query(sql).get()), "row").n;
    expect(count("SELECT COUNT(*) AS n FROM plans WHERE status = 'done'")).toBe(20);
    expect(count("SELECT COUNT(*) AS n FROM outbox WHERE status IN ('pending','processing')")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM runs WHERE status = 'uncertain'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM steps WHERE status = 'blocked'")).toBe(0);

    // Release the daemon's leases, then nothing may remain active.
    conductor.detachSession(session.id, "soak");
    expect(count("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL")).toBe(0);

    const finalPages = mustExistRow(
      checkedRow(z.object({ page_count: z.number() }), db.query("PRAGMA page_count").get()),
      "row",
    ).page_count;
    expect(finalPages).toBeLessThanOrEqual(peakPages + 20);
    expect(count("SELECT COUNT(*) AS n FROM runs")).toBe(40);
  });
});
