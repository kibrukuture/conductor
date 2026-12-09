import { describe, expect, test } from "bun:test";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { errorOf, makeCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function ctx() {
  return makeCtx({
    attach: true,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, repoGateCommand: "true" },
    },
  });
}

function createPlan(target: ReturnType<typeof ctx>) {
  return target.conductor.createPlan({
    sessionId: target.sessionId,
    title: "lifecycle",
    goal: "goal",
    steps: [STEP],
  });
}

describe("plan lifecycle", () => {
  test("submitting a draft activates it", () => {
    const target = ctx();
    const plan = createPlan(target);
    const result = target.conductor.submitPlan(plan.id);
    expect(result.plan.status).toBe("active");
    expect(result.approval).toBeNull();
  });

  test("submitting a non-draft is a conflict", () => {
    const target = ctx();
    const plan = createPlan(target);
    target.conductor.submitPlan(plan.id);
    let caught: unknown;
    try {
      target.conductor.submitPlan(plan.id);
    } catch (error) {
      caught = error;
    }
    expect(errorOf(caught).code).toBe("conflict");
  });

  test("pause and resume round-trip", () => {
    const target = ctx();
    const plan = createPlan(target);
    target.conductor.submitPlan(plan.id);
    expect(target.conductor.pausePlan(plan.id).status).toBe("paused");
    expect(target.conductor.resumePlan(plan.id).status).toBe("active");
  });

  test("cancel moves an active plan to cancelled", () => {
    const target = ctx();
    const plan = createPlan(target);
    target.conductor.submitPlan(plan.id);
    expect(target.conductor.cancelPlan(plan.id, "test").status).toBe("cancelled");
    expect(getPlan(target.db, plan.id)?.status).toBe("cancelled");
  });
});
