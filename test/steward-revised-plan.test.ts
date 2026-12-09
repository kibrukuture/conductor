import { describe, expect, test } from "bun:test";
import {
  ensurePlanFinish,
  movePlanFinishStatus,
  recordFinishMerge,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import type { StepInput } from "#src/capabilities/plans/index.ts";
import { isPlanLanded } from "#src/capabilities/steward/application/landed.ts";
import { stewardView } from "#src/capabilities/steward/application/view.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

function stepInput(key: string): StepInput {
  return {
    key,
    title: key,
    description: key,
    acceptance: [{ kind: "command" as const, command: "true" }],
  };
}

function fakePorts(): LandedPorts {
  return {
    localBranchExists: () => false,
    originBranchExists: () => false,
    isAncestor: () => true,
    findOpenPr: () => Promise.resolve(null),
    findMergedPr: () => Promise.resolve(null),
  };
}

function advanceCtx(): TestCtx {
  return makeCtx({
    attach: true,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, repoGateCommand: "true" },
    },
  });
}

function createPlan(ctx: TestCtx, keys: string[]) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "revised",
    goal: "goal",
    steps: keys.map(stepInput),
  });
}

function completeStep(ctx: TestCtx, planId: string, key: string): void {
  ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ? AND key = ?").run(planId, key);
}

function completePlan(ctx: TestCtx, planId: string): void {
  const now = ctx.clock.now();
  ctx.db
    .query(
      "UPDATE plans SET status = 'done', final_check_status = 'passed', base_commit = 'base-sha', branch = ? WHERE id = ?",
    )
    .run(`conductor/${planId}`, planId);
  ensurePlanFinish(ctx.db, planId, now);
  movePlanFinishStatus(ctx.db, planId, "pending", now);
  recordFinishMerge(
    ctx.db,
    planId,
    { number: 7, url: "https://example.test/pr/7", headSha: "head-sha" },
    "merge-sha",
    now,
  );
  movePlanFinishStatus(ctx.db, planId, "merged", now);
  appendTruthEvent(ctx.db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: "head-sha",
    payload: {
      planId,
      branch: `conductor/${planId}`,
      head: "head-sha",
      mergeCommit: "merge-sha",
      base: "master",
      pr: 7,
      url: "https://example.test/pr/7",
    },
    now,
  });
}

function planSteps(ctx: TestCtx, planId: string): string[] {
  const view = mustExist(stewardView(ctx.db, ctx.workspaceId, ctx.clock.now()), "view");
  const plan = mustExist(
    view.plans.find((candidate) => candidate.id === planId),
    "plan",
  );
  return plan.steps.map((step) => step.key);
}

describe("a revised plan keeps its done steps", () => {
  test("v2 with C still proves v1's done A, and the view shows A and C", async () => {
    const ctx = advanceCtx();
    const plan = createPlan(ctx, ["a", "b"]);
    completeStep(ctx, plan.id, "a");

    ctx.conductor.updatePlan(plan.id, { steps: [stepInput("c")] }, "tester");
    completeStep(ctx, plan.id, "c");
    completePlan(ctx, plan.id);

    const landed = await isPlanLanded(ctx.db, fakePorts(), plan.id);
    expect(landed.landed).toBe(true);
    expect(landed.missing).toEqual([]);
    expect(planSteps(ctx, plan.id)).toEqual(["a", "c"]);
  });

  test("a second revision keeps the earlier kept steps", async () => {
    const ctx = advanceCtx();
    const plan = createPlan(ctx, ["a", "b"]);
    completeStep(ctx, plan.id, "a");
    ctx.conductor.updatePlan(plan.id, { steps: [stepInput("c")] }, "tester");
    completeStep(ctx, plan.id, "c");
    ctx.conductor.updatePlan(plan.id, { steps: [stepInput("d")] }, "tester");
    completeStep(ctx, plan.id, "d");
    completePlan(ctx, plan.id);

    const landed = await isPlanLanded(ctx.db, fakePorts(), plan.id);
    expect(landed.landed).toBe(true);
    expect(planSteps(ctx, plan.id)).toEqual(["a", "c", "d"]);
  });

  test("a kept step that is not done fails the landed predicate", async () => {
    const ctx = advanceCtx();
    const plan = createPlan(ctx, ["a", "b"]);
    completeStep(ctx, plan.id, "a");

    ctx.conductor.updatePlan(plan.id, { steps: [stepInput("c")] }, "tester");
    // The kept key must still be proved by its old row; reopening it is a gap.
    ctx.db.query("UPDATE steps SET status = 'pending' WHERE plan_id = ? AND key = 'a'").run(plan.id);
    completeStep(ctx, plan.id, "c");
    completePlan(ctx, plan.id);

    const landed = await isPlanLanded(ctx.db, fakePorts(), plan.id);
    expect(landed.landed).toBe(false);
    expect(landed.missing).toContain("kept_step_status:a");
    expect(planSteps(ctx, plan.id)).toEqual(["a", "c"]);
  });

  test("a kept key that also appears in the current version is shown once", () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    ctx.db
      .query(
        `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit,
           final_check_status, created_at, updated_at)
         VALUES ('pl-dup', ?, 2, 'dup', 'goal', 'done', 'conductor/pl-dup', 'base-sha', 'passed', ?, ?)`,
      )
      .run(ctx.sessionId, now, now);
    const addStep = (id: string, version: number, key: string): void => {
      ctx.db
        .query(
          `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json,
             depends_on_json, status, created_at, updated_at)
           VALUES (?, 'pl-dup', ?, ?, ?, ?, '[]', '[]', 'done', ?, ?)`,
        )
        .run(id, version, key, key, key, now, now);
    };
    addStep("st-old-a", 1, "a");
    addStep("st-new-a", 2, "a");
    addStep("st-new-c", 2, "c");
    ctx.db
      .query(
        `INSERT INTO plan_versions (id, plan_id, version, diff_json, author, reason, created_at, updated_at)
         VALUES ('pv-dup', 'pl-dup', 2, ?, 'tester', 'plan update', ?, ?)`,
      )
      .run(JSON.stringify({ kept: ["a"], steps: [] }), now, now);

    expect(planSteps(ctx, "pl-dup")).toEqual(["a", "c"]);
  });
});
