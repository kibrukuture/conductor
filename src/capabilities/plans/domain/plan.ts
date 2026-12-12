import { z } from "zod";

const PLAN_STATUS_LIST = ["draft", "awaiting_approval", "active", "paused", "blocked", "done", "cancelled"] as const;
export type PlanStatus = (typeof PLAN_STATUS_LIST)[number];
export const FINISH_STATUS_LIST = ["none", "pending", "waiting", "merged", "failed"] as const;
export type FinishStatus = (typeof FINISH_STATUS_LIST)[number];
const STEP_STATUS_LIST = [
  "pending",
  "ready",
  "running",
  "verifying",
  "done",
  "repairing",
  "blocked",
  "cancelled",
  "stale",
  "unverified",
] as const;
export type StepStatus = (typeof STEP_STATUS_LIST)[number];

export const planRowSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  version: z.number(),
  title: z.string(),
  goal: z.string(),
  status: z.enum(PLAN_STATUS_LIST),
  priority: z.number(),
  priority_reason: z.string().nullable(),
  budget_id: z.string().nullable(),
  final_check_json: z.string().nullable(),
  final_check_status: z.enum(["none", "pending", "passed", "failed"]),
  /** The one branch this plan owns, `conductor/<planId>`, created from master. */
  branch: z.string().nullable(),
  /** The commit the plan branch was created from; the only allowed base. */
  base_commit: z.string().nullable(),
  /** The engine-owned finish phase: work is none, done requires merged. */
  finish_status: z.enum(FINISH_STATUS_LIST),
  /** The failing check and owner when the finish failed. */
  finish_error_json: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  completed_at: z.number().nullable(),
});
export type PlanRow = z.infer<typeof planRowSchema>;

export const stepRowSchema = z.object({
  id: z.string(),
  plan_id: z.string(),
  plan_version: z.number(),
  key: z.string(),
  title: z.string(),
  description: z.string(),
  acceptance_json: z.string(),
  depends_on_json: z.string(),
  status: z.enum(STEP_STATUS_LIST),
  priority: z.number(),
  max_attempts: z.number(),
  attempt_count: z.number(),
  model: z.string().nullable(),
  runtime: z.string().nullable(),
  model_variant: z.string().nullable(),
  effort_noted_at: z.number().nullable(),
  dispatch_blocked_json: z.string().nullable(),
  stale_reason: z.string().nullable(),
  /** The earliest a transient verification failure may be re-checked. */
  verify_next_at: z.number().nullable(),
  /** The first transient failure, so the wall-clock budget is measured once. */
  transient_started_at: z.number().nullable(),
  escalated_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type StepRow = z.infer<typeof stepRowSchema>;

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
