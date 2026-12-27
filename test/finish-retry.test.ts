import { describe, expect, test } from "bun:test";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { finishCandidates } from "#src/capabilities/truth/adapters/finish-candidates.ts";
import type { FinishGateDetail, FinishPullRequestPort, FinishRepo } from "#src/capabilities/truth/domain/finish.ts";
import { classifyFinishFailure, finishRetryDelayMs } from "#src/capabilities/truth/domain/finish.ts";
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
    title: "finish retry",
    goal: "classify the finish",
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

interface ForgeOptions {
  readonly gate: "pending" | "success" | "failure";
  readonly pushError?: string | undefined;
  readonly detail?: FinishGateDetail | null | undefined;
}

function forge(options: ForgeOptions): { port: FinishPullRequestPort; repo: FinishRepo } {
  const port: FinishPullRequestPort = {
    openOrFind: (input) => Promise.resolve({ number: 5, headSha: input.headSha, url: "https://example/5" }),
    gateState: () => Promise.resolve(options.gate),
    gateDetail: () => Promise.resolve(options.detail ?? null),
    merge: () => Promise.resolve("merge-5"),
    deleteBranch: () => Promise.resolve(),
  };
  const repo: FinishRepo = {
    fetch: () => undefined,
    pushBranch: () => {
      if (options.pushError) throw new Error(options.pushError);
    },
    branchHead: () => "head-5",
    isAncestor: (commit) => commit.startsWith("merge-"),
    deleteLocal: () => undefined,
  };
  return { port, repo };
}

describe("finish failure classification and retry", () => {
  test("a pending gate waits with a visible retry and never blocks", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    const now = ctx.clock.now();
    const detail: FinishGateDetail = { status: "pending", runUrl: "https://ci/5", startedAt: now - 1_000 };
    expect(await ctx.conductor.finishReadyPlans(forge({ gate: "pending", detail }))).toBe(0);

    const plan = mustExist(getPlan(ctx.db, planId), "plan");
    expect(plan.status).toBe("active");
    expect(plan.finish_status).toBe("waiting");
    const view = mustExist(statusPlan(ctx.db, planId), "view");
    expect(view.finishError).toBeNull();
    expect(view.finishWaitingReason).toContain("gate is still pending");
    expect(view.finishNextRetryAt).toBe(now + 15_000);
    expect(view.finishGate).toEqual({ status: "pending", runUrl: "https://ci/5", startedAt: now - 1_000 });
    expect(finishCandidates(ctx.db, now)).toEqual([]);
    ctx.clock.set(mustExist(view.finishNextRetryAt, "retry time"));
    expect(finishCandidates(ctx.db, ctx.clock.now())).toEqual([planId]);
  });

  test("a retryable push failure waits and retries instead of blocking", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    expect(await ctx.conductor.finishReadyPlans(forge({ gate: "success", pushError: "socket hang up" }))).toBe(0);

    const plan = mustExist(getPlan(ctx.db, planId), "plan");
    expect(plan.status).toBe("active");
    expect(plan.finish_status).toBe("waiting");
    const view = mustExist(statusPlan(ctx.db, planId), "view");
    expect(view.finishWaitingReason).toContain("cannot push");
    expect(view.finishWaitingReason).toContain("socket hang up");
    expect(view.finishNextRetryAt).toBe(ctx.clock.now() + 15_000);

    ctx.clock.set(mustExist(view.finishNextRetryAt, "retry time"));
    expect(await ctx.conductor.finishReadyPlans(forge({ gate: "success" }))).toBe(1);
    const merged = mustExist(getPlan(ctx.db, planId), "plan");
    expect(merged.finish_status).toBe("merged");
    expect(merged.status).toBe("done");
  });

  test("a check that fails on GitHub goes back to the agent with its log, and never stops the plan", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    const detail: FinishGateDetail = { status: "failure", runUrl: "https://ci/5", startedAt: ctx.clock.now() - 2_000 };
    const { port, repo } = forge({ gate: "failure", detail });
    const leaked = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("-");
    const log = `lint: src/a.ts is not formatted\nkey ${leaked}`;
    const ports = { port: { ...port, gateLog: () => Promise.resolve(log) }, repo };
    expect(await ctx.conductor.finishReadyPlans(ports)).toBe(0);

    const plan = mustExist(getPlan(ctx.db, planId), "plan");
    expect(plan.status).toBe("active");
    const repair = mustExist(
      getPlanSteps(ctx.db, planId).find((step) => step.title === "Make the project's checks on GitHub pass"),
      "repair step",
    );
    expect(repair.description).toContain("src/a.ts is not formatted");
    expect(repair.description).not.toContain(leaked);
    const view = mustExist(statusPlan(ctx.db, planId), "view");
    expect(view.finishGate).toEqual({ status: "failure", runUrl: "https://ci/5", startedAt: ctx.clock.now() - 2_000 });
    // While the repair is open there is nothing to merge.
    expect(finishCandidates(ctx.db, ctx.clock.now())).toEqual([]);
  });

  test("a GitHub failure that no repair changes stops with the check, owner and reason", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    const { port, repo } = forge({ gate: "failure" });
    let round = 0;
    const ports = {
      port: { ...port, gateLog: () => Promise.resolve(`the runner has no disk left, after ${round}s`) },
      repo: { ...repo, branchHead: () => `head-${round}` },
    };
    while (mustExist(getPlan(ctx.db, planId), "plan").status === "active" && round < 20) {
      round += 1;
      ctx.conductor.provenCommits.add(`head-${round}`);
      ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(planId);
      ctx.db.query("UPDATE plans SET final_check_status = 'passed' WHERE id = ?").run(planId);
      ctx.clock.advance(10 * 60_000);
      await ctx.conductor.finishReadyPlans(ports);
    }
    expect(getPlanSteps(ctx.db, planId)).toHaveLength(5);
    expect(mustExist(statusPlan(ctx.db, planId), "view").finishError).toEqual({
      check: "gate",
      owner: "owner",
      reason: "pull request 5 gate failed",
      at: ctx.clock.now(),
    });
  });

  test("a thrown provider error waits instead of blocking", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    const port: FinishPullRequestPort = {
      openOrFind: () => Promise.reject(new Error("provider 503")),
      gateState: () => Promise.resolve("pending"),
      merge: () => Promise.resolve("merge-5"),
      deleteBranch: () => Promise.resolve(),
    };
    const repo: FinishRepo = {
      fetch: () => undefined,
      pushBranch: () => undefined,
      branchHead: () => "head-5",
      isAncestor: (commit) => commit.startsWith("merge-"),
      deleteLocal: () => undefined,
    };
    expect(await ctx.conductor.finishReadyPlans({ port, repo })).toBe(0);
    const plan = mustExist(getPlan(ctx.db, planId), "plan");
    expect(plan.status).toBe("active");
    expect(plan.finish_status).toBe("waiting");
    expect(mustExist(statusPlan(ctx.db, planId), "view").finishWaitingReason).toContain("provider 503");
  });

  test("a push rejected on a credential is permanent", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    expect(
      await ctx.conductor.finishReadyPlans(forge({ gate: "success", pushError: "authentication failed: 401" })),
    ).toBe(0);

    const plan = mustExist(getPlan(ctx.db, planId), "plan");
    expect(plan.status).toBe("blocked");
    expect(mustExist(statusPlan(ctx.db, planId), "view").finishError?.check).toBe("push");
  });

  test("the gate run is preserved when the finish later merges", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = createSettled(ctx);
    const now = ctx.clock.now();
    const pending: FinishGateDetail = { status: "pending", runUrl: "https://ci/5", startedAt: now };
    await ctx.conductor.finishReadyPlans(forge({ gate: "pending", detail: pending }));
    const retryAt = mustExist(mustExist(statusPlan(ctx.db, planId), "view").finishNextRetryAt, "retry time");
    ctx.clock.set(retryAt);
    const success: FinishGateDetail = { status: "success", runUrl: "https://ci/5", startedAt: now };
    await ctx.conductor.finishReadyPlans(forge({ gate: "success", detail: success }));

    const merged = mustExist(statusPlan(ctx.db, planId), "view");
    expect(merged.finishStatus).toBe("merged");
    expect(merged.finishGate).toEqual({ status: "success", runUrl: "https://ci/5", startedAt: now });
  });

  test("the policy names transient and permanent failures explicitly", () => {
    expect(classifyFinishFailure("gate_pending", "still pending")).toBe("transient");
    expect(classifyFinishFailure("unmerged", "not on origin/master")).toBe("transient");
    expect(classifyFinishFailure("branch_delete", "network reset")).toBe("transient");
    expect(classifyFinishFailure("push_failed", "ECONNRESET")).toBe("transient");
    expect(classifyFinishFailure("push_failed", "403 forbidden")).toBe("permanent");
    expect(classifyFinishFailure("gate_failed", "gate exited 1")).toBe("permanent");
    expect(classifyFinishFailure("branch_missing", "no branch")).toBe("permanent");

    const now = 1_700_000_000_000;
    expect(finishRetryDelayMs(now, now)).toBe(15_000);
    expect(finishRetryDelayMs(now, now + 2 * 60_000)).toBe(60_000);
    expect(finishRetryDelayMs(now, now + 10 * 60_000)).toBe(240_000);
  });
});
