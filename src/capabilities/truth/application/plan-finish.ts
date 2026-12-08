import type { Database } from "bun:sqlite";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { evaluatePlan } from "#src/engine/domain.ts";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

/**
 * The finish is the only path from a green plan to a merge. It opens the PR,
 * waits for the required gate, merges, records the head and merge commit, and
 * deletes the branch. Anything less is a named refusal, never a silent skip.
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
  | "push_failed";

export interface OpenPullRequest {
  readonly number: number;
  readonly headSha: string;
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
  gateState(prNumber: number): Promise<"pending" | "success" | "failure">;
  merge(prNumber: number, headSha: string): Promise<string>;
  deleteBranch(branch: string): Promise<void>;
}

export interface FinishRepo {
  pushBranch(branch: string): void;
  branchHead(branch: string): string | null;
  isAncestor(commit: string, base: string): boolean;
  deleteLocal(branch: string): void;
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

function failure(kind: FinishFailure, reason: string): FinishOutcome {
  return { merged: false, kind, reason };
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
  if (!plan.branch) return failure("branch_missing", `plan ${request.planId} recorded no branch`);
  const head = request.repo.branchHead(plan.branch);
  if (!head) return failure("branch_missing", `branch ${plan.branch} does not exist`);

  const base = request.baseRef ?? "master";
  try {
    request.repo.pushBranch(plan.branch);
  } catch {
    return failure("push_failed", `cannot push ${plan.branch} to origin`);
  }
  if (request.repo.isAncestor(head, base)) {
    return failure("unmerged", `branch ${plan.branch} at ${head} is already merged into ${base}`);
  }

  const pullRequest = await request.port.openOrFind({
    branch: plan.branch,
    base,
    headSha: head,
    title: `conductor: ${plan.title}`,
    body: `Plan ${plan.id}\n\n${plan.goal}\n\nHead: ${head}`,
  });
  if (pullRequest.headSha !== head) {
    return failure("moved", `branch ${plan.branch} moved to ${pullRequest.headSha}, opened at ${head}`);
  }

  const deadlineMs = Date.now() + (request.waitMs ?? 0);
  let gate = await request.port.gateState(pullRequest.number);
  while (gate === "pending" && Date.now() < deadlineMs) {
    await Bun.sleep(request.pollMs ?? 5_000);
    gate = await request.port.gateState(pullRequest.number);
  }
  if (gate === "failure") return failure("gate_failed", `pull request ${pullRequest.number} has a failing gate`);
  if (gate === "pending") return failure("gate_pending", `pull request ${pullRequest.number} gate is still pending`);

  const mergeCommit = await request.port.merge(pullRequest.number, head);
  if (!mergeCommit) {
    return failure("unmerged", `merge of ${head} did not report a merge commit on ${base}`);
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
      pr: pullRequest.number,
      url: pullRequest.url,
    },
    now: request.now,
  });

  evaluatePlan(request.db, plan.id, request.now);

  let isBranchDeleted = true;
  try {
    await request.port.deleteBranch(plan.branch);
    request.repo.deleteLocal(plan.branch);
  } catch {
    isBranchDeleted = false;
  }

  return {
    merged: true,
    head,
    mergeCommit,
    prNumber: pullRequest.number,
    url: pullRequest.url,
    isBranchDeleted,
  };
}
