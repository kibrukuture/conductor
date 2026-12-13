import { describe, expect, test } from "bun:test";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { finishCandidates } from "#src/capabilities/truth/adapters/finish-candidates.ts";
import type { FinishPullRequestPort, FinishRepo } from "#src/capabilities/truth/index.ts";
import { evaluatePlan } from "#src/engine/domain.ts";
import { statusPlan } from "#src/engine/status-model.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

const STEP = {
  key: "one",
  title: "one",
  description: "do the work",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function createSettled(ctx: TestCtx): string {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "finish driver",
    goal: "drive the finish",
    steps: [STEP],
  });
  ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
  ctx.db
    .query(
      "UPDATE plans SET status = 'active', final_check_status = 'passed', branch = 'conductor/x', base_commit = 'base-sha' WHERE id = ?",
    )
    .run(plan.id);
  ctx.conductor.provenCommits.add("head-5");
  return plan.id;
}

function finishPorts(gate: "pending" | "success"): {
  port: FinishPullRequestPort;
  repo: FinishRepo;
  calls: { opened: number; merged: number; deleted: number };
} {
  const calls = { opened: 0, merged: 0, deleted: 0 };
  const port: FinishPullRequestPort = {
    openOrFind: (input) => {
      calls.opened += 1;
      return Promise.resolve({ number: 5, headSha: input.headSha, url: "https://example/5" });
    },
    gateState: () => Promise.resolve(gate),
    merge: () => {
      calls.merged += 1;
      return Promise.resolve("merge-5");
    },
    deleteBranch: () => {
      calls.deleted += 1;
      return Promise.resolve();
    },
  };
  const repo: FinishRepo = {
    fetch: () => undefined,
    pushBranch: () => undefined,
    branchHead: () => "head-5",
    isAncestor: (commit) => commit.startsWith("merge-"),
    deleteLocal: () => undefined,
  };
  return { port, repo, calls };
}

describe("the tick drives the finish", () => {
  test("opens the PR, waits, keeps the plan active, merges on a later tick and only then is done", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    const waiting = finishPorts("pending");
    expect(await ctx.conductor.finishReadyPlans({ port: waiting.port, repo: waiting.repo })).toBe(0);

    const waitingPlan = mustExist(getPlan(ctx.db, planId), "plan");
    expect(waitingPlan.finish_status).toBe("waiting");
    expect(waitingPlan.status).toBe("active");
    expect(waitingPlan.completed_at).toBeNull();
    const waitingRecord = mustExist(statusPlan(ctx.db, planId), "view");
    expect(waitingRecord.finishPullRequest?.number).toBe(5);
    expect(waitingRecord.finishGate?.status).toBe("pending");
    expect(waitingRecord.finishNextRetryAt).toBe(ctx.clock.now() + 15_000);
    expect(finishCandidates(ctx.db, ctx.clock.now())).toEqual([]);

    ctx.clock.advance(31_000);
    const success = finishPorts("success");
    expect(await ctx.conductor.finishReadyPlans({ port: success.port, repo: success.repo })).toBe(1);

    const mergedPlan = mustExist(getPlan(ctx.db, planId), "plan");
    expect(mergedPlan.finish_status).toBe("merged");
    expect(mergedPlan.status).toBe("done");
    const mergedRecord = mustExist(statusPlan(ctx.db, planId), "view");
    expect(mergedRecord.mergeCommit).toBe("merge-5");
    expect(mergedRecord.branchDeletedAt).not.toBeNull();
    expect(success.calls.deleted).toBe(1);
    expect(finishCandidates(ctx.db, ctx.clock.now())).toEqual([]);
  });

  test("a plan with settled work and a passed gate is not done without a merge", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    expect(mustExist(getPlan(ctx.db, planId), "plan").finish_status).toBe("none");
    expect(evaluatePlan(ctx.db, planId, ctx.clock.now())).toBe("active");
    expect(mustExist(getPlan(ctx.db, planId), "plan").completed_at).toBeNull();
  });

  test("a plan blocked by a real step failure is not a finish candidate", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    ctx.db.query("UPDATE steps SET status = 'blocked' WHERE plan_id = ?").run(planId);
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(planId);

    expect(finishCandidates(ctx.db, ctx.clock.now())).toEqual([]);
    expect(mustExist(statusPlan(ctx.db, planId), "view").finishStatus).toBe("none");
  });

  test("a waiting finish is a candidate only when its retry is due", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    const now = ctx.clock.now();
    const waiting = finishPorts("pending");
    expect(await ctx.conductor.finishReadyPlans({ port: waiting.port, repo: waiting.repo })).toBe(0);
    const view = mustExist(statusPlan(ctx.db, planId), "view");
    const retryAt = mustExist(view.finishNextRetryAt, "retry time");
    expect(finishCandidates(ctx.db, now)).toEqual([]);
    ctx.clock.set(retryAt);
    expect(finishCandidates(ctx.db, ctx.clock.now())).toEqual([planId]);
  });
});
