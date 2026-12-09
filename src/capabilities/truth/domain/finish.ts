/** The finish contract types: what a refusal is and what a PR looks like. */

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
