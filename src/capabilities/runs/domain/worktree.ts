export interface WorktreeRequest {
  readonly root: string;
  readonly planId: string;
  readonly runId: string;
  readonly baseRef?: string;
  readonly now: number;
}

export interface WorktreeRecord {
  readonly path: string;
  readonly branch: string;
  readonly baseCommit: string;
}

export interface MergeRequest {
  readonly root: string;
  readonly planId: string;
  readonly runId: string;
  readonly now: number;
  /** Re-runs the step's acceptance criteria on the merged tree. Default true. */
  readonly verifyAcceptance?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export type MergeKind = "fast_forward" | "rebase";

export type MergeFailure = "missing" | "dirty" | "conflict" | "acceptance" | "moved";

export type MergeOutcome =
  | { readonly merged: true; readonly commit: string; readonly kind: MergeKind }
  | {
      readonly merged: false;
      readonly kind: MergeFailure;
      readonly reason: string;
      /** The paths a conflict named, for the repair digest. */
      readonly paths?: readonly string[];
    };
