export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";
export type TaskStatus = "new" | "planned" | "in_progress" | "done" | "dropped";

export interface WorkspaceRow {
  id: string;
  name: string;
  root_path: string;
  policy_json: string;
  created_at: number;
  updated_at: number;
}

export interface AttemptRow {
  id: string;
  run_id: string;
  number: number;
  prompt_hash: string;
  result: string | null;
  failure_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface ApprovalRow {
  id: string;
  session_id: string | null;
  plan_id: string | null;
  step_id: string | null;
  run_id: string | null;
  kind: string;
  payload_json: string;
  status: ApprovalStatus;
  channel: string;
  token_hash: string | null;
  requested_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_by: string | null;
  reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface TaskRow {
  id: string;
  source: string;
  source_id: string;
  title: string;
  body: string | null;
  url: string | null;
  status: TaskStatus;
  priority: number;
  plan_id: string | null;
  dedupe_key: string;
  created_at: number;
  updated_at: number;
}

export interface OutboxRow {
  id: string;
  topic: string;
  payload_json: string;
  status: "pending" | "processing" | "done" | "failed" | "cancelled" | "dead_letter";
  attempts: number;
  available_at: number;
  locked_until: number | null;
  last_error: string | null;
  dedupe_key: string | null;
  next_retry_at: number | null;
  dead_letter_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface MemoryRow {
  id: string;
  workspace_id: string;
  plan_id: string | null;
  kind: string;
  text: string;
  tags_json: string;
  created_at: number;
  updated_at: number;
}

export interface ModelHealthRow {
  model: string;
  failures: number;
  cooldown_until: number | null;
  updated_at: number;
}

export interface BudgetRow {
  id: string;
  scope: "workspace" | "plan" | "day";
  scope_id: string;
  period: string;
  max_tokens: number | null;
  max_minutes: number | null;
  max_attempts: number | null;
  max_concurrent: number | null;
  used_tokens: number;
  used_minutes: number;
  used_attempts: number;
  created_at: number;
  updated_at: number;
}

export type PlanningStatus = "pending" | "draft_created" | "failed" | "cancelled";

export interface PlanningRequestRow {
  id: string;
  session_id: string;
  task_id: string | null;
  campaign_id: string | null;
  goal: string;
  status: PlanningStatus;
  plan_id: string | null;
  run_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  retry_request_id: string | null;
}
