import { describe, expect, test } from "bun:test";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { resolveTarget } from "#src/capabilities/runs/index.ts";
import { allocateSeat, getActiveSeatForPlan, getSession } from "#src/capabilities/sessions/index.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

function makePlan(ctx: ReturnType<typeof makeCtx>, key: string) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: key,
    goal: key,
    steps: [
      {
        key: "s1",
        title: "s1",
        description: "s1",
        acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
      },
    ],
  });
}

function resolveFor(ctx: ReturnType<typeof makeCtx>, planId: string) {
  const plan = mustExist(getPlan(ctx.db, planId), "plan");
  const step = mustExist(getPlanSteps(ctx.db, planId)[0], "step");
  const session = mustExist(getSession(ctx.db, plan.session_id), "session");
  return resolveTarget(ctx.conductor, step, session);
}

describe("resolveTarget", () => {
  test("each plan resolves its own seat session, not the first attached session", async () => {
    const ctx = makeCtx({ attach: true });
    const first = makePlan(ctx, "a");
    const second = makePlan(ctx, "b");
    const firstSeat = await allocateSeat(ctx.conductor, first.id);
    const secondSeat = await allocateSeat(ctx.conductor, second.id);

    const firstTarget = resolveFor(ctx, first.id);
    const secondTarget = resolveFor(ctx, second.id);
    if ("error" in firstTarget) throw new Error(firstTarget.error);
    if ("error" in secondTarget) throw new Error(secondTarget.error);

    expect(firstTarget.target.id).toBe(firstSeat.sessionId);
    expect(secondTarget.target.id).toBe(secondSeat.sessionId);
    expect(firstTarget.target.id).not.toBe(secondTarget.target.id);
    expect(firstTarget.target.id).not.toBe(ctx.sessionId);
    expect(getActiveSeatForPlan(ctx.db, first.id)?.id).toBe(firstSeat.id);
  });

  test("a plan without a seat uses its own session", () => {
    const ctx = makeCtx({ attach: true });
    const plan = makePlan(ctx, "legacy");

    const target = resolveFor(ctx, plan.id);
    if ("error" in target) throw new Error(target.error);

    expect(target.target.id).toBe(plan.session_id);
  });

  test("a seat does not borrow a session for another runtime", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = makePlan(ctx, "runtime");
    await allocateSeat(ctx.conductor, plan.id);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    ctx.db.query("UPDATE steps SET runtime = 't3code' WHERE id = ?").run(step.id);
    const updated = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    const session = mustExist(getSession(ctx.db, plan.session_id), "session");

    const target = resolveTarget(
      {
        db: ctx.db,
        runtime: ctx.conductor.runtime,
        runtimes: { ...ctx.conductor.runtimes, t3code: new FakeRuntime({ id: "t3code" }) },
      },
      updated,
      session,
    );
    expect("error" in target && target.error).toContain("step requires t3code");
  });
});
