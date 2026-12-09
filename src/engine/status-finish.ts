import type { FinishStatus } from "#src/capabilities/plans/domain/plan.ts";

/** The finish facts the row sentence needs, already parsed from the record. */
export interface FinishRowFacts {
  readonly planStatus: string;
  readonly finishStatus: FinishStatus;
  readonly error: { readonly check: string; readonly owner: string } | null;
  readonly pullRequest: { readonly number: number | null } | null;
  readonly gateStartedAt: number | null;
  readonly startedAt: number | null;
  readonly mergeCommit: string | null;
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
    const commitText = facts.mergeCommit ? ` ${facts.mergeCommit.slice(0, 8)}` : "";
    return `merged${commitText}, branch deleted`;
  }
  if (facts.finishStatus === "failed") {
    return `failed at ${facts.error?.check ?? "the finish"}, ${facts.error?.owner ?? "owner"} must fix`;
  }
  if (facts.finishStatus === "waiting") {
    const since = utcTime(facts.gateStartedAt ?? facts.startedAt);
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
