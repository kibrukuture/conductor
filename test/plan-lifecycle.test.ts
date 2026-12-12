import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { errorOf } from "#test/checked-reads.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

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
      policy: { ...DEFAULT_CONFIG.policy },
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
    // No human is ever asked: not even a pending approval row is written.
    expect(target.db.query("SELECT COUNT(*) AS n FROM approvals").get()).toEqual({ n: 0 });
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

  test("a silent revision cannot cancel a blocked step of an active plan", () => {
    const target = ctx();
    const plan = target.conductor.createPlan({
      sessionId: target.sessionId,
      title: "blocked revision",
      goal: "goal",
      steps: [STEP, { ...STEP, key: "s2", title: "two" }],
    });
    target.conductor.submitPlan(plan.id);
    target.db.query("UPDATE steps SET status = 'blocked' WHERE plan_id = ? AND key = 's2'").run(plan.id);

    expect(() => target.conductor.updatePlan(plan.id, { steps: [STEP] }, "tester")).toThrow(/blocked steps/);
    expect(getPlan(target.db, plan.id)?.version).toBe(1);
  });

  test("a blocked plan cannot silently drop its blocker either", () => {
    const target = ctx();
    const plan = target.conductor.createPlan({
      sessionId: target.sessionId,
      title: "blocked revision",
      goal: "goal",
      steps: [STEP, { ...STEP, key: "s2", title: "two" }],
    });
    target.conductor.submitPlan(plan.id);
    target.db.query("UPDATE steps SET status = 'blocked' WHERE plan_id = ? AND key = 's2'").run(plan.id);
    target.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(plan.id);

    expect(() => target.conductor.updatePlan(plan.id, { steps: [STEP] }, "tester")).toThrow(/blocked steps/);
    expect(getPlan(target.db, plan.id)?.status).toBe("blocked");

    const updated = target.conductor.updatePlan(
      plan.id,
      { steps: [STEP], reason: "dropped the step that cannot pass" },
      "tester",
    );
    expect(updated.status).toBe("active");
  });

  test("a revision with a recorded reason may replace the blocker", () => {
    const target = ctx();
    const plan = target.conductor.createPlan({
      sessionId: target.sessionId,
      title: "blocked revision",
      goal: "goal",
      steps: [STEP, { ...STEP, key: "s2", title: "two" }],
    });
    target.conductor.submitPlan(plan.id);
    target.db.query("UPDATE steps SET status = 'blocked' WHERE plan_id = ? AND key = 's2'").run(plan.id);

    const updated = target.conductor.updatePlan(
      plan.id,
      { steps: [STEP], reason: "dropped the step that cannot pass" },
      "tester",
    );

    expect(updated.version).toBe(2);
    const version = checkedRow(
      z.object({ reason: z.string().nullable() }),
      target.db.query("SELECT reason FROM plan_versions WHERE plan_id = ? AND version = 2").get(plan.id),
    );
    expect(version?.reason).toBe("dropped the step that cannot pass");
    const replaced = checkedRow(
      z.object({ status: z.string() }),
      target.db.query("SELECT status FROM steps WHERE plan_id = ? AND key = 's2'").get(plan.id),
    );
    expect(replaced?.status).toBe("cancelled");
  });

  test("a revision after the blocker is explicitly cancelled needs no reason", () => {
    const target = ctx();
    const plan = target.conductor.createPlan({
      sessionId: target.sessionId,
      title: "blocked revision",
      goal: "goal",
      steps: [STEP, { ...STEP, key: "s2", title: "two" }],
    });
    target.conductor.submitPlan(plan.id);
    target.db.query("UPDATE steps SET status = 'cancelled' WHERE plan_id = ? AND key = 's2'").run(plan.id);

    expect(() => target.conductor.updatePlan(plan.id, { steps: [STEP] }, "tester")).not.toThrow();
    expect(getPlan(target.db, plan.id)?.version).toBe(2);
  });

  test("cancel moves an active plan to cancelled", () => {
    const target = ctx();
    const plan = createPlan(target);
    target.conductor.submitPlan(plan.id);
    expect(target.conductor.cancelPlan(plan.id, "test").status).toBe("cancelled");
    expect(getPlan(target.db, plan.id)?.status).toBe("cancelled");
  });
});
