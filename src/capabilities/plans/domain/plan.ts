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
  status: PlanStatus;
  priority: number;
  priority_reason: string | null;
  budget_id: string | null;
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
}
