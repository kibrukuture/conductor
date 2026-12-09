import { describe, expect, test } from "bun:test";
import { priorPlanBlockers } from "#scripts/merge-gate.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { evaluatePlan } from "#src/engine/domain.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { makeCtx } from "#test/helpers.ts";

const NOW = 1_700_000_000_000;

const AUTO = {
  ...DEFAULT_CONFIG,
  policy: {
    ...DEFAULT_CONFIG.policy,
    autoAcceptPlans: true,
    requireVisualEvidence: false,
    requireResearchEvidence: false,
  },
};

const PLAN = {
  title: "merge gate",
  goal: "finish and merge",
  steps: [
    {
      key: "one",
      title: "one",
      description: "do the work",
      acceptance: [{ kind: "command" as const, command: "true" }],
    },
  ],
};

describe("merge gate", () => {
  test("a plan is not done before the merge event", () => {
    const ctx = makeCtx({ attach: true, config: AUTO });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, ...PLAN });
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    ctx.db
      .query("UPDATE plans SET status = 'active', final_check_status = 'passed', base_commit = 'base' WHERE id = ?")
      .run(plan.id);

    expect(evaluatePlan(ctx.db, plan.id, NOW)).toBe("active");

    appendTruthEvent(ctx.db, {
      stepId: null,
      runId: null,
      event: "plan.merged",
      commitSha: "head-sha",
      payload: { planId: plan.id },
      now: NOW,
    });
    ctx.db.query("UPDATE plans SET finish_status = 'merged' WHERE id = ?").run(plan.id);
    expect(evaluatePlan(ctx.db, plan.id, NOW)).toBe("done");
  });

  test("activation is refused while a prior plan in the workspace is unmerged", () => {
    const ctx = makeCtx({ attach: true, config: AUTO });
    const first = ctx.conductor.createPlan({ sessionId: ctx.sessionId, ...PLAN });
    ctx.db.query("UPDATE plans SET base_commit = 'base' WHERE id = ?").run(first.id);
    ctx.conductor.submitPlan(first.id);
    // The one-active guard is about an active plan. A finished plan with an
    // unmerged branch must still reach the branch gate.
    ctx.db.query("UPDATE plans SET status = 'done' WHERE id = ?").run(first.id);

    const second = ctx.conductor.createPlan({ sessionId: ctx.sessionId, ...PLAN });
    expect(() => ctx.conductor.submitPlan(second.id)).toThrow(/unmerged branch/);

    ctx.conductor.abandonPlan(first.id, "superseded");
    expect(() => ctx.conductor.submitPlan(second.id)).not.toThrow();
  });

  test("a prior plan in another workspace does not block", () => {
    const one = makeCtx({ attach: true, config: AUTO });
    const first = one.conductor.createPlan({ sessionId: one.sessionId, ...PLAN });
    one.conductor.submitPlan(first.id);

    const other = makeCtx({ attach: true, config: AUTO });
    const second = other.conductor.createPlan({ sessionId: other.sessionId, ...PLAN });
    expect(() => other.conductor.submitPlan(second.id)).not.toThrow();
  });

  test("the fixture refuses an unmerged prior plan", () => {
    expect(
      priorPlanBlockers([{ id: "prior", branch: "conductor/prior", isMerged: false, isAbandoned: false }]),
    ).toEqual(["prior"]);
    expect(
      priorPlanBlockers([
        { id: "merged", branch: "conductor/merged", isMerged: true, isAbandoned: false },
        { id: "abandoned", branch: "conductor/abandoned", isMerged: false, isAbandoned: true },
      ]),
    ).toEqual([]);
  });
});
