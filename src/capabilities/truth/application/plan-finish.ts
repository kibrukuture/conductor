import type { Database } from "bun:sqlite";
import { setPlanFinishStatus } from "#src/capabilities/plans/application/finish-status.ts";
import { awaitGateState } from "#src/capabilities/truth/application/plan-gate.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { audit, evaluatePlan } from "#src/engine/domain.ts";
import { parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

/**
 * The finish is the only path from a green plan to a merge. It reuses or opens
 * the PR, gates on the exact head, merges, proves the merge on origin, deletes
 * both branches, and only then records the merge. Anything less is a named
 * refusal that blocks the plan with the failing check and owner.
 */

export type FinishFailure =
  | "not_found"
  | "incomplete"
  | "gate_not_passed"
  | "branch_missing"
  | "moved"
  | "gate_pending"
  | "gate_failed"
  | "unmerged"
  | "push_failed"
  | "branch_delete";

export interface OpenPullRequest {
  readonly number: number;
  readonly headSha: string;
  readonly url: string;
}

export interface MergedPullRequest {
  readonly commit: string;
  readonly head: string;
  readonly number: number;
  readonly url: string;
}

export interface FinishPullRequestPort {
  openOrFind(input: {
    readonly branch: string;
    readonly base: string;
    readonly headSha: string;
    readonly title: string;
    readonly body: string;
  }): Promise<OpenPullRequest>;
  /** A pull request already merged for this branch, so a retry records it. */
  findMerged?(branch: string): Promise<MergedPullRequest | null>;
  gateState(prNumber: number): Promise<"pending" | "success" | "failure">;
  merge(prNumber: number, headSha: string): Promise<string>;
  deleteBranch(branch: string): Promise<void>;
}

export interface FinishRepo {
  fetch?(): void;
  pushBranch(branch: string): void;
  branchHead(branch: string): string | null;
  isAncestor(commit: string, base: string): boolean;
  deleteLocal(branch: string, base?: string): void;
}

export interface FinishRequest {
  readonly db: Database;
  readonly planId: string;
  readonly now: number;
  readonly baseRef?: string | undefined;
  readonly port: FinishPullRequestPort;
  readonly repo: FinishRepo;
  readonly waitMs?: number | undefined;
  readonly pollMs?: number | undefined;
}

export type FinishOutcome =
  | {
      readonly merged: true;
      readonly head: string;
      readonly mergeCommit: string;
      readonly prNumber: number;
      readonly url: string;
      readonly isBranchDeleted: boolean;
    }
  | { readonly merged: false; readonly kind: FinishFailure; readonly reason: string };

interface PlanFacts {
  readonly id: string;
  readonly status: string;
  readonly title: string;
  readonly goal: string;
  readonly branch: string | null;
  readonly final_check_status: string;
}

interface StepFacts {
  readonly key: string;
  readonly status: string;
}

interface MergeFacts {
  readonly head: string;
  readonly mergeCommit: string;
  readonly prNumber: number;
  readonly url: string;
}

function failure(kind: FinishFailure, reason: string): FinishOutcome {
  return { merged: false, kind, reason };
}

/** A merge recorded by an earlier finish attempt, so a retry never duplicates it. */
function readMergeEvent(db: Database, planId: string): MergeFacts | null {
  const event = rowOf<{ payload_json: string }>(
    db
      .query(
        "SELECT payload_json FROM truth_events WHERE event = 'plan.merged' AND json_extract(payload_json, '$.planId') = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(planId),
  );
  if (!event) return null;
  const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
  return {
    head: typeof payload["head"] === "string" ? payload["head"] : "",
    mergeCommit: typeof payload["mergeCommit"] === "string" ? payload["mergeCommit"] : "",
    prNumber: typeof payload["pr"] === "number" ? payload["pr"] : 0,
    url: typeof payload["url"] === "string" ? payload["url"] : "",
  };
}

function blockPlanOnCheck(
  request: FinishRequest,
  planId: string,
  kind: FinishFailure,
  check: string,
  reason: string,
): FinishOutcome {
  setPlanFinishStatus(request.db, planId, "failed", request.now, { check, owner: "owner" });
  audit(request.db, request.now, "system", "plan.finish_blocked", "plan", planId, undefined, { kind, check, reason });
  return failure(kind, reason);
}

export async function finishPlan(request: FinishRequest): Promise<FinishOutcome> {
  const plan = rowOf<PlanFacts>(
    request.db
      .query("SELECT id, status, title, goal, branch, final_check_status FROM plans WHERE id = ?")
      .get(request.planId),
  );
  if (!plan) return failure("not_found", `plan ${request.planId}`);
  if (plan.final_check_status === "pending") {
    return failure("gate_not_passed", `plan ${request.planId} has not finished its final check`);
  }
  if (plan.final_check_status === "failed") {
    return failure("gate_not_passed", `plan ${request.planId} failed its final check`);
  }
  const steps = rowsOf<StepFacts>(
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
  if (!plan.branch) {
    return blockPlanOnCheck(request, plan.id, "branch_missing", "branch", `plan ${request.planId} recorded no branch`);
  }

  const recorded = readMergeEvent(request.db, plan.id);
  if (recorded) {
    setPlanFinishStatus(request.db, plan.id, "merged", request.now);
    evaluatePlan(request.db, plan.id, request.now);
    return { merged: true, ...recorded, isBranchDeleted: true };
  }

  const base = request.baseRef ?? "master";
  const remoteBase = `origin/${base}`;
  setPlanFinishStatus(request.db, plan.id, "pending", request.now);
  let fetchError: string | null = null;
  try {
    request.repo.fetch?.();
  } catch (error) {
    fetchError = String(error);
  }
  if (fetchError) return blockPlanOnCheck(request, plan.id, "unmerged", "fetch", fetchError);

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
      return blockPlanOnCheck(request, plan.id, "branch_missing", "branch", `branch ${plan.branch} does not exist`);
    }
    try {
      request.repo.pushBranch(plan.branch);
    } catch {
      return blockPlanOnCheck(request, plan.id, "push_failed", "push", `cannot push ${plan.branch} to origin`);
    }
    pullRequest = await request.port.openOrFind({
      branch: plan.branch,
      base,
      headSha: head,
      title: `conductor: ${plan.title}`,
      body: `Plan ${plan.id}\n\n${plan.goal}\n\nHead: ${head}`,
    });
    if (pullRequest.headSha !== head) {
      return blockPlanOnCheck(
        request,
        plan.id,
        "moved",
        "head",
        `branch ${plan.branch} moved to ${pullRequest.headSha}, opened at ${head}`,
      );
    }
    const gate = await awaitGateState(request, pullRequest.number);
    if (gate === "failure") {
      return blockPlanOnCheck(
        request,
        plan.id,
        "gate_failed",
        "gate",
        `pull request ${pullRequest.number} gate failed`,
      );
    }
    if (gate === "pending") {
      setPlanFinishStatus(request.db, plan.id, "waiting", request.now);
      return failure("gate_pending", `pull request ${pullRequest.number} gate is still pending`);
    }
    mergeCommit = await request.port.merge(pullRequest.number, head);
    if (!mergeCommit) {
      return blockPlanOnCheck(request, plan.id, "unmerged", "merge", `merge of ${head} did not report a commit`);
    }
  }

  fetchError = null;
  try {
    request.repo.fetch?.();
  } catch (error) {
    fetchError = String(error);
  }
  if (fetchError) return blockPlanOnCheck(request, plan.id, "unmerged", "fetch", fetchError);
  if (!request.repo.isAncestor(mergeCommit, remoteBase)) {
    return blockPlanOnCheck(
      request,
      plan.id,
      "unmerged",
      "merge",
      `merge commit ${mergeCommit} is not on ${remoteBase}`,
    );
  }

  try {
    await request.port.deleteBranch(plan.branch);
    request.repo.deleteLocal(plan.branch, base);
  } catch (error) {
    return blockPlanOnCheck(request, plan.id, "branch_delete", "branch delete", String(error));
  }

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
