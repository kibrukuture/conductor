import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const PLAN = {
  title: "versioned chain",
  goal: "only the current version dispatches",
};

function stepOf(ctx: ReturnType<typeof makeCtx>, planId: string, key: string) {
  return mustExist(
    getPlanSteps(ctx.db, planId).find((step) => step.key === key),
    `step ${key}`,
  );
}

describe("plan versions", () => {
  test("an update cancels the superseded step chain", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      ...PLAN,
      steps: [{ key: "old", title: "Old", description: "first", acceptance: [{ kind: "command", command: "true" }] }],
    });
    const old = stepOf(ctx, plan.id, "old");
    ctx.db.query("UPDATE steps SET status = 'ready' WHERE id = ?").run(old.id);

    ctx.conductor.updatePlan(
      plan.id,
      {
        steps: [
          {
            key: "current",
            title: "Current",
            description: "second",
            acceptance: [{ kind: "command", command: "true" }],
          },
        ],
      },
      "tester",
    );

    const cancelled = checkedRows(
      z.object({ status: z.string() }),
      ctx.db.query("SELECT status FROM steps WHERE id = ?").all(old.id),
    );
    expect(cancelled[0]?.status).toBe("cancelled");
    expect(getPlanSteps(ctx.db, plan.id).map((step) => step.key)).toEqual(["current"]);
  });

  test("dispatch ignores a ready step from a superseded version", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      ...PLAN,
      steps: [{ key: "old", title: "Old", description: "first", acceptance: [{ kind: "command", command: "true" }] }],
    });
    const old = stepOf(ctx, plan.id, "old");
    ctx.conductor.updatePlan(
      plan.id,
      {
        steps: [
          {
            key: "current",
            title: "Current",
            description: "second",
            acceptance: [{ kind: "command", command: "true" }],
          },
        ],
      },
      "tester",
    );
    // Simulate a stale ready step left by a parallel path.
    ctx.db.query("UPDATE steps SET status = 'ready' WHERE id = ?").run(old.id);
    const current = stepOf(ctx, plan.id, "current");
    ctx.db.query("UPDATE steps SET status = 'ready' WHERE id = ?").run(current.id);

    const submitted = ctx.conductor.submitPlan(plan.id);
    if (submitted.approval) await ctx.conductor.decide(submitted.approval.id, "approved", "tester");

    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
    const runs = checkedRows(z.object({ step_id: z.string() }), ctx.db.query("SELECT step_id FROM runs").all());
    expect(runs).toHaveLength(1);
    expect(runs[0]?.step_id).toBe(stepOf(ctx, plan.id, "current").id);
    const stale = checkedRows(
      z.object({ status: z.string() }),
      ctx.db.query("SELECT status FROM steps WHERE id = ?").all(old.id),
    );
    expect(stale[0]?.status).toBe("ready");
  });
});
