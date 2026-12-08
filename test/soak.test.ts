import { describe, expect, test } from "bun:test";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

describe("soak (fast)", () => {
  test("20 plans over bounded ticks leave nothing stuck and the database bounded", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt-soak", "ws");
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "soak",
      workspaceRoot: "/tmp",
      config: {
        ...DEFAULT_CONFIG,
        policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
        budgets: { workspace: { maxTokens: 1_000_000, maxMinutes: 10_000, maxAttempts: 10_000, maxConcurrent: 4 } },
      },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "s", rootPath: "/tmp" }),
      "conductor.registerWorkspace({ name:  s , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-soak" });
    conductor.attachSession(session.id, "soak");

    for (let i = 0; i < 20; i++) {
      const plan = conductor.createPlan({
        sessionId: session.id,
        title: `soak ${i}`,
        goal: "g",
        steps: [
          { key: "s1", title: "one", description: "d", acceptance: [] },
          { key: "s2", title: "two", description: "d", dependsOn: ["s1"], acceptance: [] },
        ],
      });
      conductor.submitPlan(plan.id);
    }

    let peakPages = 0;
    let ticks = 0;
    for (; ticks < 200; ticks++) {
      await conductor.tick();
      const pages = (db.query("PRAGMA page_count").get() as { page_count: number }).page_count;
      peakPages = Math.max(peakPages, pages);
      const active = (db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'active'").get() as { n: number }).n;
      if (active === 0) break;
    }
    expect(ticks).toBeLessThanOrEqual(200);

    const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
    expect(count("SELECT COUNT(*) AS n FROM plans WHERE status = 'done'")).toBe(20);
    expect(count("SELECT COUNT(*) AS n FROM outbox WHERE status IN ('pending','processing')")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM runs WHERE status = 'uncertain'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM steps WHERE status = 'blocked'")).toBe(0);

    // Release the daemon's leases, then nothing may remain active.
    conductor.detachSession(session.id, "soak");
    expect(count("SELECT COUNT(*) AS n FROM leases WHERE released_at IS NULL")).toBe(0);

    const finalPages = (db.query("PRAGMA page_count").get() as { page_count: number }).page_count;
    expect(finalPages).toBeLessThanOrEqual(peakPages + 20);
    expect(count("SELECT COUNT(*) AS n FROM runs")).toBe(40);
  });
});
