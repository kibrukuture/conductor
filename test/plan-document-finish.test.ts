import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  recordFinishDetails,
  recordFinishMerge,
  recordFinishWaiting,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { setPlanFinishStatus } from "#src/engine/domain.ts";
import { statusPlan } from "#src/engine/status-model.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "first",
  description: "do the work",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function createPlan(ctx: TestCtx): string {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "finish document",
    goal: "document the finish",
    steps: [STEP],
  }).id;
}

function documentOf(ctx: TestCtx, planId: string): string {
  const plan = mustExist(getPlan(ctx.db, planId), "plan");
  const step = mustExist(getPlanSteps(ctx.db, planId)[0], "step");
  const relative = ctx.conductor.writePlanDocument(plan, step, ctx.root);
  return readFileSync(join(ctx.root, relative), "utf8");
}

function detailOf(ctx: TestCtx, planId: string): string {
  return mustExist(statusPlan(ctx.db, planId), "view").finishDetail;
}

describe("the plan document finish", () => {
  test("the Finish section is present before the finish starts", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    const doc = documentOf(ctx, planId);
    expect(doc).toContain("## Finish (engine-owned)");
    expect(doc).toContain("Status: none");
    expect(doc).toContain("Detail: after the final check");
    expect(doc).toContain("Current step: s1");
  });

  test("every finish state is written from the shared view", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    const now = ctx.clock.now();

    expect(setPlanFinishStatus(ctx.db, planId, "pending", now)).toBe(true);
    expect(documentOf(ctx, planId)).toContain("Status: pending");
    expect(documentOf(ctx, planId)).toContain(`Detail: ${detailOf(ctx, planId)}`);

    recordFinishWaiting(ctx.db, planId, { number: 9, url: "https://example/9", headSha: "head-9" }, now, {
      status: "pending",
      runUrl: "https://ci/9",
      startedAt: now - 60_000,
    });
    recordFinishDetails(ctx.db, planId, { nextRetryAt: now + 30_000 }, now);
    expect(setPlanFinishStatus(ctx.db, planId, "waiting", now)).toBe(true);
    const waiting = documentOf(ctx, planId);
    expect(waiting).toContain("Status: waiting");
    expect(waiting).toContain(`Detail: PR #9, gate pending since`);
    expect(waiting).toContain(`Retry at: ${new Date(now + 30_000).toISOString()}`);

    expect(setPlanFinishStatus(ctx.db, planId, "merged", now)).toBe(true);
    recordFinishMerge(
      ctx.db,
      planId,
      { number: 9, url: "https://example/9", headSha: "head-9" },
      "abcdef1234567890",
      now,
    );
    const merged = documentOf(ctx, planId);
    expect(merged).toContain("Status: merged");
    expect(merged).toContain("Detail: merged abcdef12, branch deleted");
    expect(merged).not.toContain("Retry at:");

    const failedPlan = createPlan(ctx);
    expect(setPlanFinishStatus(ctx.db, failedPlan, "pending", now)).toBe(true);
    expect(
      setPlanFinishStatus(ctx.db, failedPlan, "failed", now, {
        check: "gate: failure",
        owner: "ops",
        reason: "gate exited 1",
      }),
    ).toBe(true);
    const failedDoc = documentOf(ctx, failedPlan);
    expect(failedDoc).toContain("Status: failed");
    expect(failedDoc).toContain("Detail: failed at gate: failure, ops must fix");
    expect(failedDoc).toContain("Current step: Finish");
  });

  test("the current step line names the phase", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    expect(documentOf(ctx, planId)).toContain("Current step: s1");

    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(planId);
    expect(documentOf(ctx, planId)).toContain("Current step: Final check");

    ctx.db.query("UPDATE plans SET final_check_status = 'passed' WHERE id = ?").run(planId);
    expect(documentOf(ctx, planId)).toContain("Current step: Finish");

    expect(setPlanFinishStatus(ctx.db, planId, "pending", ctx.clock.now())).toBe(true);
    expect(documentOf(ctx, planId)).toContain("Current step: Finish");
  });

  test("the rules separate the agent from the engine", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    const doc = documentOf(ctx, planId);
    expect(doc).toContain("Agent rules:");
    expect(doc).toContain("Do not push to the default branch. Use the conductor/ branch prefix.");
    expect(doc).toContain("Do not force push and do not delete branches.");
    expect(doc).toContain("Engine rules:");
    expect(doc).toContain("The engine finish opens or reuses the plan pull request.");
    expect(doc).toContain("It records the merge commit and deletes the plan branch after the merge.");
    expect(doc).toContain("These steps belong to the engine; the agent must not perform them.");
    expect(doc).not.toContain("- Never force push and never delete branches.");
  });
});
