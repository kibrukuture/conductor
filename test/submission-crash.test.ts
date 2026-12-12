import { describe, expect, test } from "bun:test";
import { recoverSubmittedPlans, submitPlan } from "#src/engine/domain.ts";
import { getPlan } from "#src/engine/store.ts";
import { makeCtx, pendingApproval } from "#test/conductor-fixture.ts";

function draftIn(ctx: ReturnType<typeof makeCtx>): string {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "p",
    goal: "g",
    steps: [{ key: "s", title: "S", description: "d", acceptance: [{ kind: "command", command: "true" }] }],
  }).id;
}

describe("a crash while a plan is submitted", () => {
  test("leaves a draft or a started plan, never something in between", () => {
    const ctx = makeCtx({ attach: true });
    const planId = draftIn(ctx);
    // The last write of the submission fails, as it would when the process dies there.
    ctx.db.run(`CREATE TRIGGER crash BEFORE INSERT ON audit_log WHEN NEW.action = 'plan.activated'
                BEGIN SELECT RAISE(ABORT, 'crash'); END`);
    expect(() => submitPlan(ctx.db, planId, 1)).toThrow("crash");
    expect(getPlan(ctx.db, planId)?.status).toBe("draft");
    ctx.db.run("DROP TRIGGER crash");
    expect(submitPlan(ctx.db, planId, 2).status).toBe("active");
  });

  test("a plan an older version left in between is a draft again after a restart", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = draftIn(ctx);
    ctx.db.query("UPDATE plans SET status = 'awaiting_approval' WHERE id = ?").run(planId);
    await ctx.conductor.recover();
    expect(getPlan(ctx.db, planId)?.status).toBe("draft");
  });

  test("a plan somebody was really asked about is left alone", () => {
    const ctx = makeCtx({ attach: true });
    const planId = draftIn(ctx);
    ctx.db.query("UPDATE plans SET status = 'awaiting_approval' WHERE id = ?").run(planId);
    const approval = pendingApproval(ctx.conductor, 1, ctx.sessionId);
    ctx.db.query("UPDATE approvals SET plan_id = ? WHERE id = ?").run(planId, approval.id);
    expect(recoverSubmittedPlans(ctx.db, 2)).toBe(0);
  });
});
