import type { FinishStatus } from "#src/capabilities/plans/domain/plan.ts";

/** The finish facts every status surface reports, from the one record. */
export interface StatusFinishError {
  readonly check: string;
  readonly owner: string;
  readonly reason: string | null;
  readonly at: number | null;
}

export interface StatusFinishPullRequest {
  readonly number: number | null;
  readonly url: string | null;
  readonly headSha: string | null;
  readonly state: string | null;
}

export interface StatusFinishGate {
  readonly status: string | null;
  readonly runUrl: string | null;
  readonly startedAt: number | null;
}

export interface StatusFinishSummary {
  readonly status: FinishStatus;
  readonly error: StatusFinishError | null;
  readonly pullRequest: StatusFinishPullRequest | null;
  readonly gate: StatusFinishGate | null;
  readonly mergeCommit: string | null;
  readonly mergedAt: number | null;
  readonly branchDeletedAt: number | null;
  readonly nextRetryAt: number | null;
  readonly detail: string;
}

/** Everything the finish summary and the row sentence need, already parsed. */
export interface FinishRowFacts {
  readonly planStatus: string;
  readonly finishStatus: FinishStatus;
  readonly error: StatusFinishError | null;
  readonly pullRequest: StatusFinishPullRequest | null;
  readonly gate: StatusFinishGate | null;
  readonly startedAt: number | null;
  readonly mergeCommit: string | null;
  readonly mergedAt: number | null;
  readonly branchDeletedAt: number | null;
  readonly nextRetryAt: number | null;
  readonly currentKey: string | null;
  readonly currentStatus: string | null;
  readonly currentReason: string | null;
}

function utcTime(ms: number | null): string | null {
  return ms === null ? null : `${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

/** The finish row sentence, from the record and the blocking step. */
export function finishDetail(facts: FinishRowFacts): string {
  if (facts.finishStatus === "merged") {
    if (facts.pullRequest?.state === "none") return "no change to land, branch deleted";
    const commitText = facts.mergeCommit ? ` ${facts.mergeCommit.slice(0, 8)}` : "";
    return `merged${commitText}, branch deleted`;
  }
  if (facts.finishStatus === "failed") {
    return `failed at ${facts.error?.check ?? "the finish"}, ${facts.error?.owner ?? "owner"} must fix`;
  }
  if (facts.finishStatus === "waiting") {
    const since = utcTime(facts.gate?.startedAt ?? facts.startedAt);
    if (facts.pullRequest?.number)
      return `PR #${facts.pullRequest.number}, gate pending${since ? ` since ${since}` : ""}`;
    return `waiting on the pull request gate${since ? ` since ${since}` : ""}`;
  }
  if (facts.finishStatus === "pending") return "opening the PR";
  if (facts.planStatus === "blocked" && facts.currentStatus === "blocked") {
    return `not started: blocked on ${facts.currentKey ?? "a step"}${facts.currentReason ? ` (${facts.currentReason})` : ""}`;
  }
  return "after the final check";
}

/** The same finish fields under every surface: card, status, document, CLI, MCP. */
export function finishSummary(facts: FinishRowFacts): StatusFinishSummary {
  return {
    status: facts.finishStatus,
    error: facts.error,
    pullRequest: facts.pullRequest,
    gate: facts.gate,
    mergeCommit: facts.mergeCommit,
    mergedAt: facts.mergedAt,
    branchDeletedAt: facts.branchDeletedAt,
    nextRetryAt: facts.nextRetryAt,
    detail: finishDetail(facts),
  };
}
