import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { statusSnapshot } from "#src/app/status-card.ts";
import {
  recordFinishDetails,
  recordFinishMerge,
  recordFinishWaiting,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { setPlanFinishStatus } from "#src/engine/domain.ts";
import { type StatusPlan, statusPlan, statusPlans } from "#src/engine/status-model.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const STEP = {
  key: "one",
  title: "one",
  description: "do the work",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

async function startPlan(ctx: TestCtx) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "finish view",
    goal: "one plan view",
    steps: [STEP],
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  if (submitted.approval) await ctx.conductor.decide(submitted.approval.id, "approved", "tester");
  return plan;
}

function viewOf(ctx: TestCtx, planId: string): StatusPlan {
  return mustExist(statusPlan(ctx.db, planId), "plan view");
}

function byId(plans: readonly StatusPlan[], planId: string): StatusPlan {
  return mustExist(
    plans.find((plan) => plan.id === planId),
    "plan in the set",
  );
}

function documentOf(ctx: TestCtx, planId: string): string {
  const plan = mustExist(getPlan(ctx.db, planId), "plan");
  const step = mustExist(getPlanSteps(ctx.db, planId)[0], "step");
  const path = ctx.conductor.writePlanDocument(plan, step, ctx.root);
  return readFileSync(join(ctx.root, path), "utf8");
}

describe("the one plan view", () => {
  test("the card, conductor.status() and the document carry the same waiting finish", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await startPlan(ctx);
    const now = ctx.clock.now();
    expect(setPlanFinishStatus(ctx.db, plan.id, "pending", now)).toBe(true);
    recordFinishWaiting(ctx.db, plan.id, { number: 7, url: "https://example/7", headSha: "head-7" }, now);
    recordFinishDetails(ctx.db, plan.id, { nextRetryAt: now + 15_000 }, now);
    expect(setPlanFinishStatus(ctx.db, plan.id, "waiting", now)).toBe(true);

    const view = viewOf(ctx, plan.id);
    expect(view.finishStatus).toBe("waiting");
    expect(view.finishPullRequest).toEqual({
      number: 7,
      url: "https://example/7",
      headSha: "head-7",
      state: "open",
    });
    expect(view.finishGate?.status).toBe("pending");
    expect(view.finishNextRetryAt).toBe(now + 15_000);
    expect(view.finishWaitingReason).toContain("pull request 7");
    expect(view.finishError).toBeNull();

    const card = byId(statusSnapshot(ctx.conductor).plans, plan.id);
    const statusBody = ctx.conductor.status();
    expect(statusBody["plans"]).toEqual(statusPlans(ctx.db, ctx.clock.now()));
    for (const other of [card]) {
      expect(other.finishStatus).toBe(view.finishStatus);
      expect(other.finishPullRequest).toEqual(view.finishPullRequest);
      expect(other.finishGate).toEqual(view.finishGate);
      expect(other.finishNextRetryAt).toBe(view.finishNextRetryAt);
      expect(other.mergeCommit).toBeNull();
    }

    expect(documentOf(ctx, plan.id)).toContain("## Finish (engine-owned)");
    expect(documentOf(ctx, plan.id)).toContain("Status: waiting");
    expect(documentOf(ctx, plan.id)).toContain("Detail: PR #7, gate pending");
  });

  test("a finish change is visible everywhere with no second plan shape", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await startPlan(ctx);
    const now = ctx.clock.now();
    expect(setPlanFinishStatus(ctx.db, plan.id, "pending", now)).toBe(true);
    recordFinishWaiting(ctx.db, plan.id, { number: 9, url: "https://example/9", headSha: "head-9" }, now);
    expect(setPlanFinishStatus(ctx.db, plan.id, "waiting", now)).toBe(true);
    expect(setPlanFinishStatus(ctx.db, plan.id, "merged", now + 1_000)).toBe(true);
    recordFinishMerge(
      ctx.db,
      plan.id,
      { number: 9, url: "https://example/9", headSha: "head-9" },
      "merge-9",
      now + 1_000,
    );

    const view = viewOf(ctx, plan.id);
    expect(view.finishStatus).toBe("merged");
    expect(view.mergeCommit).toBe("merge-9");
    expect(view.mergedAt).toBe(now + 1_000);
    expect(view.branchDeletedAt).toBe(now + 1_000);
    expect(view.finishPullRequest?.state).toBe("merged");

    const card = byId(statusSnapshot(ctx.conductor).plans, plan.id);
    expect(ctx.conductor.status()["plans"]).toEqual(statusPlans(ctx.db, ctx.clock.now()));
    expect(card.mergeCommit).toBe("merge-9");
    expect(documentOf(ctx, plan.id)).toContain("Status: merged");
    expect(documentOf(ctx, plan.id)).toContain("Detail: merged merge-9, branch deleted");

    const cardSource = readFileSync(join(process.cwd(), "src/app/status-card.ts"), "utf8");
    expect(cardSource).toContain("statusPlans");
    expect(cardSource).not.toContain("FROM plans");
    expect(cardSource).not.toContain("FROM runs");
    expect(cardSource).not.toContain("truth_events");
    expect(cardSource).not.toContain("audit_log");
  });

  test("a failed finish projects the check, owner and reason to every surface", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await startPlan(ctx);
    const now = ctx.clock.now();
    expect(setPlanFinishStatus(ctx.db, plan.id, "pending", now)).toBe(true);
    expect(
      setPlanFinishStatus(ctx.db, plan.id, "failed", now, {
        check: "gate: failure",
        owner: "ops",
        reason: "the required gate exited 1",
      }),
    ).toBe(true);

    expect(ctx.conductor.status()["plans"]).toEqual(statusPlans(ctx.db, ctx.clock.now()));
    for (const view of [viewOf(ctx, plan.id), byId(statusSnapshot(ctx.conductor).plans, plan.id)]) {
      expect(view.finishStatus).toBe("failed");
      expect(view.finishError).toEqual({
        check: "gate: failure",
        owner: "ops",
        reason: "the required gate exited 1",
        at: now,
      });
    }
    expect(documentOf(ctx, plan.id)).toContain("Status: failed");
    expect(documentOf(ctx, plan.id)).toContain("Detail: failed at gate: failure, ops must fix");
  });
});
