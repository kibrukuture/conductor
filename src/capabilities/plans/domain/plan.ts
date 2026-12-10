export type PlanStatus = "draft" | "awaiting_approval" | "active" | "paused" | "blocked" | "done" | "cancelled";
export type FinishStatus = "none" | "pending" | "waiting" | "merged" | "failed";
export type StepStatus =
  | "pending"
  | "ready"
  | "running"
  | "verifying"
  | "done"
  | "repairing"
  | "blocked"
  | "cancelled"
  | "stale"
  | "unverified";

export interface PlanRow {
  id: string;
  session_id: string;
  version: number;
  title: string;
  goal: string;
  contract_key: string | null;
  surfaces_json: string;
  status: PlanStatus;
  budget_id: string | null;
  parent_plan_id: string | null;
  parent_step_id: string | null;
  final_check_json: string | null;
  final_check_status: "none" | "pending" | "passed" | "failed";
  /** The one branch this plan owns, `conductor/<planId>`, created from master. */
  branch: string | null;
  /** The commit the plan branch was created from; the only allowed base. */
  base_commit: string | null;
  /** The engine-owned finish phase: work is none, done requires merged. */
  finish_status: FinishStatus;
  /** The failing check and owner when the finish failed. */
  finish_error_json: string | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface StepRow {
  id: string;
  plan_id: string;
  plan_version: number;
  key: string;
  title: string;
  description: string;
  acceptance_json: string;
  depends_on_json: string;
  status: StepStatus;
  priority: number;
  max_attempts: number;
  attempt_count: number;
  model: string | null;
  runtime: string | null;
  child_plan_id: string | null;
  delegate_json: string | null;
  verifier_json: string | null;
  verifier_plan_id: string | null;
  verifier_feedback: string | null;
  model_variant: string | null;
  effort_noted_at: number | null;
  dispatch_blocked_json: string | null;
  stale_reason: string | null;
  /** The earliest a transient verification failure may be re-checked. */
  verify_next_at: number | null;
  /** The first transient failure, so the wall-clock budget is measured once. */
  transient_started_at: number | null;
  escalated_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface StepInput {
  key: string;
  title: string;
  description: string;
  acceptance?: unknown[] | undefined;
  dependsOn?: string[] | undefined;
  priority?: number | undefined;
  maxAttempts?: number | undefined;
  /** Preferred model for this step, when the runtime can switch. */
  model?: string | undefined;
  /** Runtime adapter id for this step, when a workspace has more than one. */
  runtime?: string | undefined;
  /** Expand this step into its own child plan before doing any work. */
  delegate?:
    | {
        title: string;
        goal: string;
        steps: StepInput[];
        /** What the child is for; it selects a model role. */
        kind?: "explore" | "review" | "implement" | "test" | undefined;
        /** How much model the child needs. */
        tier?: "small" | "standard" | "large" | undefined;
      }
    | undefined;
  /** After acceptance passes, require an independent verdict against this rubric. */
  verifyWith?: { rubric: string; maxAttempts?: number | undefined } | undefined;
}
