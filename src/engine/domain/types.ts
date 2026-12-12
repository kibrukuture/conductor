import { z } from "zod";

const APPROVAL_STATUS_LIST = ["pending", "approved", "denied", "expired", "cancelled"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUS_LIST)[number];
const TASK_STATUS_LIST = ["new", "planned", "in_progress", "done", "dropped"] as const;
export type TaskStatus = (typeof TASK_STATUS_LIST)[number];

export const workspaceRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  root_path: z.string(),
  policy_json: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type WorkspaceRow = z.infer<typeof workspaceRowSchema>;

export const attemptRowSchema = z.object({
  id: z.string(),
  run_id: z.string(),
  number: z.number(),
  prompt_hash: z.string(),
  result: z.string().nullable(),
  failure_json: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type AttemptRow = z.infer<typeof attemptRowSchema>;

export const approvalRowSchema = z.object({
  id: z.string(),
  session_id: z.string().nullable(),
  plan_id: z.string().nullable(),
  step_id: z.string().nullable(),
  run_id: z.string().nullable(),
  kind: z.string(),
  payload_json: z.string(),
  status: z.enum(APPROVAL_STATUS_LIST),
  channel: z.string(),
  token_hash: z.string().nullable(),
  requested_at: z.number(),
  expires_at: z.number(),
  decided_at: z.number().nullable(),
  decided_by: z.string().nullable(),
  reason: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type ApprovalRow = z.infer<typeof approvalRowSchema>;

export const taskRowSchema = z.object({
  id: z.string(),
  source: z.string(),
  source_id: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  url: z.string().nullable(),
  status: z.enum(TASK_STATUS_LIST),
  priority: z.number(),
  plan_id: z.string().nullable(),
  dedupe_key: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type TaskRow = z.infer<typeof taskRowSchema>;

export const outboxRowSchema = z.object({
  id: z.string(),
  topic: z.string(),
  payload_json: z.string(),
  status: z.enum(["pending", "processing", "done", "failed", "cancelled", "dead_letter"]),
  attempts: z.number(),
  available_at: z.number(),
  locked_until: z.number().nullable(),
  last_error: z.string().nullable(),
  dedupe_key: z.string().nullable(),
  next_retry_at: z.number().nullable(),
  dead_letter_reason: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type OutboxRow = z.infer<typeof outboxRowSchema>;

export const memoryRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  plan_id: z.string().nullable(),
  kind: z.string(),
  text: z.string(),
  tags_json: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type MemoryRow = z.infer<typeof memoryRowSchema>;

export const modelHealthRowSchema = z.object({
  model: z.string(),
  failures: z.number(),
  cooldown_until: z.number().nullable(),
  updated_at: z.number(),
});
export type ModelHealthRow = z.infer<typeof modelHealthRowSchema>;

export const budgetRowSchema = z.object({
  id: z.string(),
  scope: z.enum(["workspace", "plan", "day"]),
  scope_id: z.string(),
  period: z.string(),
  max_tokens: z.number().nullable(),
  max_minutes: z.number().nullable(),
  max_attempts: z.number().nullable(),
  max_concurrent: z.number().nullable(),
  used_tokens: z.number(),
  used_minutes: z.number(),
  used_attempts: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type BudgetRow = z.infer<typeof budgetRowSchema>;

const PLANNING_STATUS_LIST = ["pending", "draft_created", "failed", "cancelled"] as const;
export type PlanningStatus = (typeof PLANNING_STATUS_LIST)[number];

export const planningRequestRowSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  task_id: z.string().nullable(),
  goal: z.string(),
  status: z.enum(PLANNING_STATUS_LIST),
  plan_id: z.string().nullable(),
  run_id: z.string().nullable(),
  error: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  retry_request_id: z.string().nullable(),
});
export type PlanningRequestRow = z.infer<typeof planningRequestRowSchema>;
