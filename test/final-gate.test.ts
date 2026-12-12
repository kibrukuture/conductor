import { beforeEach, describe, expect, test } from "bun:test";
import { z } from "zod";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";
import { makeCtx, type TestCtx, THREE_STEPS } from "#test/conductor-fixture.ts";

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

  function start(finalCheck?: { kind: "command"; command: string }[]) {
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "gated",
      goal: "g",
      steps: THREE_STEPS,
      finalCheck,
    });
    ctx.conductor.submitPlan(plan.id);
    return plan;
  }

  test("a plan with no caller gate still runs the repo gate", async () => {
    const plan = start();
    await runPlan(ctx, plan.id);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").final_check_status).toBe("passed");
  });

  test("a pending gate keeps the plan active even when every step is done", async () => {
    const plan = start([{ kind: "command", command: "true" }]);
    // Run until all steps are done.
    for (let i = 0; i < 20; i++) {
      const steps = checkedRows(
        z.object({ status: z.string() }),
        ctx.conductor.db.query("SELECT status FROM steps WHERE plan_id = ? AND plan_version = 1").all(plan.id),
      );
      if (steps.every((s) => s.status === "done")) break;
      await ctx.conductor.tick();
    }
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").final_check_status).toBe("pending");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("active");
  });

  test("a passing gate ends the plan done", async () => {
    const plan = start([{ kind: "command", command: "test -d ." }]);
    await runPlan(ctx, plan.id);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").final_check_status).toBe("passed");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
  });

  test("a failed final check goes back to the agent, which fixes it; nobody is asked", async () => {
    const plan = start([{ kind: "command", command: "test -f fixed.txt" }]);
    await runPlan(ctx, plan.id, 40);
    const done = mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)");
    expect(done.status).toBe("done");
    expect(done.final_check_status).toBe("passed");
    const repair = mustExistRow(
      checkedRow(
        z.object({ key: z.string(), status: z.string(), description: z.string() }),
        ctx.db
          .query("SELECT key, status, description FROM steps WHERE plan_id = ? AND key LIKE 'final-repair-%'")
          .get(plan.id),
      ),
      "repair step",
    );
    expect(repair.key).toBe("final-repair-1");
    expect(repair.status).toBe("done");
    expect(repair.description).toContain("test -f fixed.txt");
    expect(ctx.db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
  });

  test("a final check that cannot pass goes back to the agent and never counts as done", async () => {
    const plan = start([{ kind: "command", command: "echo gate broke >&2; exit 3" }]);
    await runPlan(ctx, plan.id, 200);
    // A failed final gate never counts as done, even when every step is.
    expect(getPlan(ctx.db, plan.id)?.status).not.toBe("done");
    await ctx.conductor.tick();
    expect(getPlan(ctx.db, plan.id)?.status).not.toBe("done");
    const audit = mustExistRow(
      checkedRow(
        z.object({ after_json: z.string() }),
        ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'plan.final_check_repair_requested'").get(),
      ),
      "row",
    );
    expect(audit.after_json).toContain("gate broke");
  });

  test("steps still gate each other before the final check runs", async () => {
    const plan = start([{ kind: "command", command: "true" }]);
    await ctx.conductor.tick();
    const steps = checkedRows(
      z.object({ key: z.string(), status: z.string() }),
      ctx.db.query("SELECT key, status FROM steps WHERE plan_id = ? AND plan_version = 1 ORDER BY key").all(plan.id),
    );
    expect(steps.filter((s) => s.status !== "pending").length).toBeLessThanOrEqual(1);
  });
});
