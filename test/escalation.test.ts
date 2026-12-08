import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function setup(options: { enabled: boolean }) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-escalate-"));
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      models: {
        roles: { plan: ["frontier-model"], execute: ["exec-model"], review: [] },
        cooldownMs: 300_000,
        prices: {},
      },
      policy: {
        ...DEFAULT_CONFIG.policy,
        autoAcceptPlans: true,
        escalation: { enabled: options.enabled, extraAttempts: 1, role: "plan" },
      },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "e", rootPath: root }),
    "conductor.registerWorkspace({ name:  e , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "doomed",
    goal: "g",
    steps: [
      {
        key: "s1",
        title: "never satisfies",
        description: "d",
        acceptance: [{ kind: "file", path: "never.txt", contains: "x" }],
        maxAttempts: 1,
      },
    ],
  });
  conductor.submitPlan(plan.id);
  return { db, clock, runtime, conductor, plan };
}

async function runUntilBlocked(ctx: ReturnType<typeof setup>): Promise<void> {
  for (let i = 0; i < 15; i++) {
    const status = mustExist(getPlan(ctx.db, ctx.plan.id), "getPlan(ctx.db, ctx.plan.id)").status;
    if (status === "blocked") return;
    await ctx.conductor.tick();
  }
  throw new Error("plan never blocked");
}

describe("self-healing escalation", () => {
  test("a blocked step escalates exactly once onto the plan model", async () => {
    const ctx = setup({ enabled: true });
    await runUntilBlocked(ctx);
    expect(mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]").status).toBe(
      "blocked",
    );

    await ctx.conductor.tick();
    const escalated = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]");
    expect(escalated.escalated_at).not.toBeNull();
    expect(escalated.max_attempts).toBe(2);
    expect(escalated.model).toBe("frontier-model");
    expect(mustExist(getPlan(ctx.db, ctx.plan.id), "getPlan(ctx.db, ctx.plan.id)").status).toBe("active");

    // It dispatches on the frontier model.
    expect(ctx.runtime.modelSwitches.map((s) => s.model)).toContain("frontier-model");

    // It fails again and blocks, but does not escalate a second time.
    await runUntilBlocked(ctx);
    await ctx.conductor.tick();
    const again = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]");
    expect(again.escalated_at).not.toBeNull();
    expect(again.max_attempts).toBe(2);
    expect(mustExist(getPlan(ctx.db, ctx.plan.id), "getPlan(ctx.db, ctx.plan.id)").status).toBe("blocked");
    const audit = mustExistRow(
      rowOf<{
        n: number;
      }>(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'step.escalated'").get()),
      "row",
    );
    expect(audit.n).toBe(1);
  });

  test("escalation disabled leaves the plan blocked", async () => {
    const ctx = setup({ enabled: false });
    await runUntilBlocked(ctx);
    await ctx.conductor.tick();
    const step = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]");
    expect(step.status).toBe("blocked");
    expect(step.escalated_at).toBeNull();
    expect(step.max_attempts).toBe(1);
    expect(mustExist(getPlan(ctx.db, ctx.plan.id), "getPlan(ctx.db, ctx.plan.id)").status).toBe("blocked");
  });
});
