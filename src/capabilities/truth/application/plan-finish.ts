import type {
  FinishFailure,
  FinishOutcome,
  FinishRequest,
  OpenPullRequest,
} from "#src/capabilities/truth/domain/finish.ts";

export type {
  FinishFailure,
  FinishOutcome,
  FinishPorts,
  FinishPullRequestPort,
  FinishRepo,
  FinishRequest,
  MergedPullRequest,
  OpenPullRequest,
} from "#src/capabilities/truth/domain/finish.ts";

import { z } from "zod";
import { awaitGateState } from "#src/capabilities/truth/application/finish/finish-gate-wait.ts";
import { landNoChange } from "#src/capabilities/truth/application/finish/finish-no-change.ts";
import { completeRecordedFinish } from "#src/capabilities/truth/application/finish/finish-recorded.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { setPlanFinishStatus } from "#src/engine/domain/plan-status.ts";
import {
  blockFinish,
  evaluatePlan,
  failFinish,
  readGateDetail,
  recordFinishAttempt,
  recordFinishDetails,
  recordFinishGate,
  recordFinishMerge,
  recordFinishWaiting,
  requestFinalCheck,
  syncFinishBase,
  transition,
} from "#src/engine/domain.ts";
import { toJson } from "#src/shared/core.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const planFactsSchema = z.object({
  id: z.string(),
  status: z.string(),
  title: z.string(),
  goal: z.string(),
  branch: z.string().nullable(),
  base_commit: z.string().nullable(),
  final_check_status: z.string(),
});

const stepFactsSchema = z.object({ key: z.string(), status: z.string() });

function failure(kind: FinishFailure, reason: string): FinishOutcome {
  return { merged: false, kind, reason };
}

export async function finishPlan(request: FinishRequest): Promise<FinishOutcome> {
  const plan = checkedRow(
    planFactsSchema,
    request.db
      .query("SELECT id, status, title, goal, branch, base_commit, final_check_status FROM plans WHERE id = ?")
      .get(request.planId),
  );
  if (!plan) return failure("not_found", `plan ${request.planId}`);
  if (plan.final_check_status === "pending") {
    return failure("gate_not_passed", `plan ${request.planId} has not finished its final check`);
  }
  if (plan.final_check_status === "failed") {
    return failure("gate_not_passed", `plan ${request.planId} failed its final check`);
  }
  const steps = checkedRows(
    stepFactsSchema,
    request.db
      .query(
        "SELECT key, status FROM steps WHERE plan_id = ? AND plan_version = (SELECT version FROM plans WHERE id = ?)",
      )
      .all(request.planId, request.planId),
  );
  if (steps.length === 0) return failure("incomplete", "the plan has no steps");
  const unfinishedSteps = steps.filter((step) => step.status !== "done" && step.status !== "cancelled");
  if (unfinishedSteps.length > 0) {
    return failure("incomplete", `steps are not done: ${unfinishedSteps.map((step) => step.key).join(", ")}`);
  }
  if (!plan.base_commit) {
    return failure("branch_missing", `plan ${request.planId} has no base to merge`);
  }
  if (!plan.branch) {
    return blockFinish(
      request.db,
      plan.id,
      request.now,
      "branch_missing",
      "branch",
      `plan ${request.planId} recorded no branch`,
    );
  }

  const recordedOutcome = completeRecordedFinish(request, plan.id);
  if (recordedOutcome) return recordedOutcome;

  const base = request.baseRef ?? "master";
  const remoteBase = `origin/${base}`;
  if (plan.status === "blocked") transition(request.db, "plans", plan.id, ["blocked"], "active", {}, request.now);
  setPlanFinishStatus(request.db, plan.id, "pending", request.now);
  recordFinishAttempt(request.db, plan.id, request.now);
  let fetchError: string | null = null;
  try {
    request.repo.fetch?.();
  } catch (error) {
    fetchError = String(error);
  }
  if (fetchError) return failFinish(request.db, plan.id, request.now, "unmerged", "fetch", fetchError);

  let head = request.repo.branchHead(plan.branch) ?? "";
  let pullRequest: OpenPullRequest | null = null;
  let mergeCommit = "";
  const mergedPullRequest = await request.port.findMerged?.(plan.branch);
  if (mergedPullRequest) {
    head = mergedPullRequest.head || head;
    mergeCommit = mergedPullRequest.commit;
    pullRequest = { number: mergedPullRequest.number, headSha: head, url: mergedPullRequest.url };
  } else {
    if (!head) {
      return blockFinish(
        request.db,
        plan.id,
        request.now,
        "branch_missing",
        "branch",
        `branch ${plan.branch} does not exist`,
      );
    }
    if (request.repo.isAncestor(head, remoteBase)) {
      return landNoChange(request, { id: plan.id, branch: plan.branch, baseCommit: plan.base_commit }, head, base);
    }
    if (!request.isProven(head)) {
      requestFinalCheck(request.db, plan.id, head, request.now);
      return failure("gate_not_passed", `commit ${head} is checked again before it is merged`);
    }
    try {
      request.repo.pushBranch(plan.branch);
    } catch (error) {
      return failFinish(
        request.db,
        plan.id,
        request.now,
        "push_failed",
        "push",
        `cannot push ${plan.branch} to origin: ${String(error)}`,
      );
    }
    const openInput = {
      branch: plan.branch,
      base,
      headSha: head,
      title: `conductor: ${plan.title}`,
      body: `Plan ${plan.id}\n\n${plan.goal}\n\nHead: ${head}`,
    };
    pullRequest = await request.port.openOrFind(openInput);
    // GitHub takes a moment to move the PR head after a push. A head that is
    // merely behind is catching up; only a diverged head is a real move.
    if (pullRequest.headSha !== head && request.repo.isAncestor(pullRequest.headSha, head)) {
      for (let attempt = 0; attempt < 20 && pullRequest.headSha !== head; attempt++) {
        await Bun.sleep(500);
        pullRequest = await request.port.openOrFind(openInput);
      }
    }
    if (pullRequest.headSha !== head) {
      return blockFinish(
        request.db,
        plan.id,
        request.now,
        "moved",
        "head",
        `branch ${plan.branch} moved to ${pullRequest.headSha}, opened at ${head}`,
      );
    }
    recordFinishDetails(request.db, plan.id, { prJson: toJson({ ...pullRequest, state: "open" }) }, request.now);
    const gate = await awaitGateState(request.port, pullRequest.number, request.waitMs ?? 0, request.pollMs ?? 5_000);
    const detail = await readGateDetail(request.port, pullRequest.number);
    if (detail) recordFinishGate(request.db, plan.id, detail, request.now);
    if (gate === "failure") {
      return failFinish(
        request.db,
        plan.id,
        request.now,
        "gate_failed",
        "gate",
        `pull request ${pullRequest.number} gate failed`,
      );
    }
    if (gate === "pending") {
      setPlanFinishStatus(request.db, plan.id, "waiting", request.now);
      recordFinishWaiting(
        request.db,
        plan.id,
        { number: pullRequest.number, url: pullRequest.url, headSha: pullRequest.headSha },
        request.now,
        detail ?? undefined,
      );
      return failFinish(
        request.db,
        plan.id,
        request.now,
        "gate_pending",
        "gate",
        `pull request ${pullRequest.number} gate is still pending`,
      );
    }
    mergeCommit = await request.port.merge(pullRequest.number, head);
    if (!mergeCommit) {
      return failFinish(
        request.db,
        plan.id,
        request.now,
        "unmerged",
        "merge",
        `merge of ${head} did not report a commit`,
      );
    }
  }

  fetchError = null;
  try {
    request.repo.fetch?.();
  } catch (error) {
    fetchError = String(error);
  }
  if (fetchError) return failFinish(request.db, plan.id, request.now, "unmerged", "fetch", fetchError);
  if (!request.repo.isAncestor(mergeCommit, remoteBase)) {
    return failFinish(
      request.db,
      plan.id,
      request.now,
      "unmerged",
      "merge",
      `merge commit ${mergeCommit} is not on ${remoteBase}`,
    );
  }
  syncFinishBase(request.db, request.repo, plan.id, base, mergeCommit, request.now);

  try {
    await request.port.deleteBranch(plan.branch);
    request.repo.deleteLocal(plan.branch, base);
  } catch (error) {
    return failFinish(request.db, plan.id, request.now, "branch_delete", "branch delete", String(error));
  }

  recordFinishMerge(
    request.db,
    plan.id,
    pullRequest ? { number: pullRequest.number, url: pullRequest.url, headSha: head } : null,
    mergeCommit,
    request.now,
  );
  appendTruthEvent(request.db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: head,
    payload: {
      planId: plan.id,
      branch: plan.branch,
      head,
      mergeCommit,
      base,
      pr: pullRequest?.number ?? 0,
      url: pullRequest?.url ?? "",
    },
    now: request.now,
  });
  setPlanFinishStatus(request.db, plan.id, "merged", request.now);
  evaluatePlan(request.db, plan.id, request.now);

  return {
    merged: true,
    head,
    mergeCommit,
    prNumber: pullRequest?.number ?? 0,
    url: pullRequest?.url ?? "",
    isBranchDeleted: true,
  };
}
