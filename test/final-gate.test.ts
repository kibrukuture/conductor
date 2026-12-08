import { beforeEach, describe, expect, test } from "bun:test";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx, THREE_STEPS } from "#test/helpers.ts";

async function runPlan(ctx: TestCtx, planId: string, ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    const status = mustExist(getPlan(ctx.db, planId), "getPlan(ctx.db, planId)").status;
    if (status === "done" || status === "blocked") return;
    await ctx.conductor.tick();
  }
}

describe("plan-level final gate", () => {
  let ctx: TestCtx;
  beforeEach(() => {
    ctx = makeCtx({ attach: true });
  });

  async function start(finalCheck?: { kind: "command"; command: string }[]) {
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "gated",
      goal: "g",
      steps: THREE_STEPS,
      finalCheck,
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    return plan;
  }

  test("a plan with no caller gate still runs the repo gate", async () => {
    const plan = await start();
    await runPlan(ctx, plan.id);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").final_check_status).toBe("passed");
  });

  test("a pending gate keeps the plan active even when every step is done", async () => {
    const plan = await start([{ kind: "command", command: "true" }]);
    // Run until all steps are done.
    for (let i = 0; i < 20; i++) {
      const steps = rowsOf<{ status: string }>(
        ctx.conductor.db.query("SELECT status FROM steps WHERE plan_id = ? AND plan_version = 1").all(plan.id),
      );
      if (steps.every((s) => s.status === "done")) break;
      await ctx.conductor.tick();
    }
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").final_check_status).toBe("pending");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("active");
  });

  test("a passing gate ends the plan done", async () => {
    const plan = await start([{ kind: "command", command: "test -d ." }]);
    await runPlan(ctx, plan.id);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").final_check_status).toBe("passed");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
  });

  test("a failing gate blocks the plan and is audited", async () => {
    const plan = await start([{ kind: "command", command: "echo gate broke >&2; exit 3" }]);
    await runPlan(ctx, plan.id);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").final_check_status).toBe("failed");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("blocked");
    // A failed final gate never counts as done, even when every step is.
    await ctx.conductor.tick();
    expect(getPlan(ctx.db, plan.id)?.status).not.toBe("done");
    const audit = mustExistRow(
      rowOf<{
        after_json: string;
      }>(ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'plan.final_check_failed'").get()),
      "row",
    );
    expect(audit.after_json).toContain("gate broke");
  });

  test("steps still gate each other before the final check runs", async () => {
    const plan = await start([{ kind: "command", command: "true" }]);
    await ctx.conductor.tick();
    const steps = rowsOf<{ key: string; status: string }>(
      ctx.db.query("SELECT key, status FROM steps WHERE plan_id = ? AND plan_version = 1 ORDER BY key").all(plan.id),
    );
    expect(steps.filter((s) => s.status !== "pending").length).toBeLessThanOrEqual(1);
  });
});
