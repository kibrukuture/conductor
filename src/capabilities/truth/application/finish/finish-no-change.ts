import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import type { FinishOutcome, FinishRequest } from "#src/capabilities/truth/domain/finish.ts";
import { setPlanFinishStatus } from "#src/engine/domain/plan-status.ts";
import { evaluatePlan, recordFinishNoChange, syncFinishBase } from "#src/engine/domain.ts";

export interface NoChangePlan {
  readonly id: string;
  readonly branch: string;
  readonly baseCommit: string;
}

/**
 * The branch adds no commit the base does not already contain, so a pull
 * request would be empty and the provider would refuse it. The plan still
 * landed: its result is on the base at `head`. Record that as an explicit
 * no-change merge, delete the branch, and close the plan. There is no fake
 * pull request and no error string to match.
 */
export async function landNoChange(
  request: FinishRequest,
  plan: NoChangePlan,
  head: string,
  baseRef: string,
): Promise<FinishOutcome> {
  syncFinishBase(request.db, request.repo, plan.id, baseRef, head, request.now);
  try {
    await request.port.deleteBranch(plan.branch);
  } catch {
    // A branch with no commit may never have reached origin; nothing is lost.
  }
  recordFinishNoChange(request.db, plan.id, head, request.now);
  appendTruthEvent(request.db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: head,
    payload: {
      planId: plan.id,
      branch: plan.branch,
      head,
      mergeCommit: head,
      base: plan.baseCommit,
      pr: 0,
      url: "",
      isNoChange: true,
    },
    now: request.now,
  });
  setPlanFinishStatus(request.db, plan.id, "merged", request.now);
  evaluatePlan(request.db, plan.id, request.now);
  try {
    request.repo.deleteLocal(plan.branch, baseRef);
  } catch {
    // The record is durable; a stale local ref is cleanup, not a finish failure.
  }
  return { merged: true, head, mergeCommit: head, prNumber: 0, url: "", isBranchDeleted: true };
}
