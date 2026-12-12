import { z } from "zod";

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
export const truthCandidateSchema = z.object({
  step_id: z.string(),
  plan_id: z.string(),
  plan_version: z.number(),
  key: z.string(),
  step_status: z.enum(["done", "stale"]),
  stale_reason: z.string().nullable(),
  acceptance_json: z.string(),
  depends_on_json: z.string(),
  root_path: z.string(),
  branch: z.string().nullable(),
  plan_base_commit: z.string().nullable(),
  run_id: z.string().nullable(),
  base_commit: z.string().nullable(),
  result_commit: z.string().nullable(),
  result_tree: z.string().nullable(),
  changed_paths_json: z.string().nullable(),
  evidence_hash: z.string().nullable(),
  no_code_change: z.number().nullable(),
});
export type TruthCandidate = z.infer<typeof truthCandidateSchema>;
