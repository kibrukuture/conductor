import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { getPlanSteps, type StepInput } from "#src/capabilities/plans/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

function step(key: string, dependsOn: string[] = []): StepInput {
  return {
    key,
    title: key,
    description: `do ${key}`,
    acceptance: [{ kind: "command", command: "true" }],
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
  };
}

async function activePlan(ctx: TestCtx, steps: StepInput[]) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "slices",
    goal: "do work",
    steps,
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  if (submitted.approval) await ctx.conductor.decide(submitted.approval.id, "approved", "owner");
  return plan;
}

function stepStatus(ctx: TestCtx, stepId: string): string {
  return mustExist(
    checkedRows(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM steps WHERE id = ?").all(stepId))[0],
    "step status",
  ).status;
}

function stepIdOf(ctx: TestCtx, planId: string, key: string): string {
  return mustExist(
    getPlanSteps(ctx.db, planId).find((entry) => entry.key === key),
    `step ${key}`,
  ).id;
}

describe("version slices", () => {
  test("an active plan accepts a new one-to-three-step version", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await activePlan(ctx, [step("one")]);

    const updated = ctx.conductor.updatePlan(plan.id, { steps: [step("two")] }, "owner");

    expect(updated.version).toBe(2);
    expect(updated.status).toBe("active");
    const current = getPlanSteps(ctx.db, plan.id);
    expect(current.map((entry) => entry.key)).toEqual(["two"]);
    expect(current[0]?.status).toBe("ready");
  });

  test("a done step keeps its row and satisfies a new version dependency", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await activePlan(ctx, [step("one")]);
    const oneId = stepIdOf(ctx, plan.id, "one");
    ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(oneId);

    ctx.conductor.updatePlan(plan.id, { steps: [step("two", ["one"])] }, "owner");

    expect(stepStatus(ctx, oneId)).toBe("done");
    const current = getPlanSteps(ctx.db, plan.id);
    expect(current.map((entry) => entry.key)).toEqual(["two"]);
    expect(current[0]?.status).toBe("ready");
  });

  test("a superseded unstarted step is cancelled and a running step is kept", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await activePlan(ctx, [step("one"), step("two")]);
    const runningId = stepIdOf(ctx, plan.id, "one");
    const pendingId = stepIdOf(ctx, plan.id, "two");
    ctx.db.query("UPDATE steps SET status = 'running' WHERE id = ?").run(runningId);
    ctx.db.query("UPDATE steps SET status = 'pending' WHERE id = ?").run(pendingId);

    ctx.conductor.updatePlan(plan.id, { steps: [step("three")] }, "owner");

    expect(stepStatus(ctx, runningId)).toBe("running");
    expect(stepStatus(ctx, pendingId)).toBe("cancelled");
    expect(getPlanSteps(ctx.db, plan.id).map((entry) => entry.key)).toEqual(["three"]);
  });

  test("a blocked plan revises and becomes active again", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await activePlan(ctx, [step("one")]);
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(plan.id);
    ctx.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(stepIdOf(ctx, plan.id, "one"));

    const updated = ctx.conductor.updatePlan(
      plan.id,
      { steps: [step("two")], reason: "the blocker is replaced by a new slice" },
      "owner",
    );

    expect(updated.status).toBe("active");
    expect(getPlanSteps(ctx.db, plan.id)[0]?.status).toBe("ready");
  });

  test("a paused plan revises and stays paused", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await activePlan(ctx, [step("one")]);
    ctx.conductor.pausePlan(plan.id);

    const updated = ctx.conductor.updatePlan(plan.id, { steps: [step("two")] }, "owner");

    expect(updated.status).toBe("paused");
    expect(getPlanSteps(ctx.db, plan.id).map((entry) => entry.key)).toEqual(["two"]);
  });

  test("a slice carries at most three steps and a terminal plan takes no version", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await activePlan(ctx, [step("one")]);

    expect(() =>
      ctx.conductor.updatePlan(plan.id, { steps: [step("a"), step("b"), step("c"), step("d")] }, "owner"),
    ).toThrow(/one to three/);

    ctx.conductor.cancelPlan(plan.id, "test");
    expect(() => ctx.conductor.updatePlan(plan.id, { steps: [step("two")] }, "owner")).toThrow(/can be updated/);
  });

  test("a version cannot redefine a key that is already done", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await activePlan(ctx, [step("one")]);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(stepIdOf(ctx, plan.id, "one"));

    expect(() => ctx.conductor.updatePlan(plan.id, { steps: [step("one")] }, "owner")).toThrow(/already done/);
  });
});
