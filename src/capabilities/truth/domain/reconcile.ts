export type FindingReason =
  | "commit_missing"
  | "commit_unreachable"
  | "tree_mismatch"
  | "reverted"
  | "protected_path_changed"
  | "acceptance_failed"
  | "unbound";

/** One done step whose recorded truth no longer holds. */
export interface TruthFinding {
  readonly stepId: string;
  readonly planId: string;
  readonly key: string;
  readonly runId: string | null;
  readonly reason: FindingReason;
  readonly detail: string;
}

export interface TruthReport {
  readonly checkedSteps: number;
  readonly unboundSteps: number;
  readonly unverifiedSteps: number;
  readonly staleSteps: number;
  readonly reprovenSteps: number;
  readonly blockedSteps: number;
  readonly reboundSteps: number;
  readonly requeuedSteps: number;
  readonly noRepositorySteps: number;
  readonly findings: readonly TruthFinding[];
}

export interface TruthOptions {
  readonly now: number;
  /** Reachable ref the recorded commit must belong to. Defaults to HEAD. */
  readonly ref?: string;
  /** Overrides the per-plan workspace root. Tests and one-off audits use it. */
  readonly root?: string;
  /** Re-runs acceptance in the workspace as it is now. Off for ordinary ticks. */
  readonly verifyAcceptance?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  /** Paths changed by a commit carrying a Conductor-Gate-Work declaration. */
  readonly approvedPaths?: ReadonlySet<string>;
}

/** A step row joined with the run that is supposed to prove it. */
export interface TruthCandidate {
  readonly step_id: string;
  readonly plan_id: string;
  readonly plan_version: number;
  readonly key: string;
  readonly step_status: "done" | "stale";
  readonly stale_reason: string | null;
  readonly acceptance_json: string;
  readonly depends_on_json: string;
  readonly root_path: string;
  readonly branch: string | null;
  readonly plan_base_commit: string | null;
  readonly run_id: string | null;
  readonly base_commit: string | null;
  readonly result_commit: string | null;
  readonly result_tree: string | null;
  readonly changed_paths_json: string | null;
  readonly evidence_hash: string | null;
  readonly no_code_change: number;
}
