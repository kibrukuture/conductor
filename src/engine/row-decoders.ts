import { z } from "zod";
import type { PlanRow, StepRow } from "#src/capabilities/plans/domain/plan.ts";
import type { RunRow } from "#src/capabilities/runs/domain/run.ts";
import type { SessionRow } from "#src/capabilities/sessions/domain/session.ts";
import type { WorkspaceRow } from "#src/engine/domain/types.ts";
import { ConductorError } from "#src/shared/core.ts";
import { decode } from "#src/shared/schema.ts";

const planRowSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  version: z.number().int(),
  title: z.string(),
  goal: z.string(),
  status: z.enum(["draft", "awaiting_approval", "active", "paused", "blocked", "done", "cancelled"]),
  budget_id: z.string().nullable(),
  parent_plan_id: z.string().nullable(),
  parent_step_id: z.string().nullable(),
  final_check_json: z.string().nullable(),
  final_check_status: z.enum(["none", "pending", "passed", "failed"]),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  completed_at: z.number().int().nullable(),
}) satisfies z.ZodType<PlanRow>;

const stepRowSchema = z.object({
  id: z.string(),
  plan_id: z.string(),
  plan_version: z.number().int(),
  key: z.string(),
  title: z.string(),
  description: z.string(),
  acceptance_json: z.string(),
  depends_on_json: z.string(),
  status: z.enum([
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
  ]),
  priority: z.number().int(),
  max_attempts: z.number().int(),
  attempt_count: z.number().int(),
  model: z.string().nullable(),
  runtime: z.string().nullable(),
  child_plan_id: z.string().nullable(),
  delegate_json: z.string().nullable(),
  verifier_json: z.string().nullable(),
  verifier_plan_id: z.string().nullable(),
  verifier_feedback: z.string().nullable(),
  model_variant: z.string().nullable(),
  effort_noted_at: z.number().int().nullable(),
  dispatch_blocked_json: z.string().nullable(),
  escalated_at: z.number().int().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
}) satisfies z.ZodType<StepRow>;

const runRowSchema = z.object({
  id: z.string(),
  step_id: z.string(),
  session_id: z.string(),
  attempt: z.number().int(),
  status: z.enum(["queued", "running", "succeeded", "failed", "uncertain", "cancelled"]),
  started_at: z.number().int().nullable(),
  ended_at: z.number().int().nullable(),
  exit_code: z.number().int().nullable(),
  summary: z.string().nullable(),
  token_usage_json: z.string().nullable(),
  base_commit: z.string().nullable(),
  result_commit: z.string().nullable(),
  result_tree: z.string().nullable(),
  changed_paths_json: z.string().nullable(),
  evidence_hash: z.string().nullable(),
  evidence_path: z.string().nullable(),
  worktree_path: z.string().nullable(),
  no_code_change: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
}) satisfies z.ZodType<RunRow>;

const sessionRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  runtime: z.string(),
  runtime_session_id: z.string(),
  mode: z.enum(["off", "auto", "on"]),
  classification_score: z.number().int().nullable(),
  classification_reasons_json: z.string().nullable(),
  classification_decision: z
    .enum(["ephemeral", "ask", "propose", "attached", "declined", "promoted", "detached", "disabled"])
    .nullable(),
  classification_request_hash: z.string().nullable(),
  classifier_version: z.string().nullable(),
  classified_at: z.number().int().nullable(),
  attached_at: z.number().int().nullable(),
  detached_at: z.number().int().nullable(),
  continuation_count: z.number().int(),
  last_continuation_at: z.number().int().nullable(),
  force_handoff_at: z.number().int().nullable(),
  canary_pending_at: z.number().int().nullable(),
  canary_expected_json: z.string().nullable(),
  thread_busy_since: z.number().int().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
}) satisfies z.ZodType<SessionRow>;

const workspaceRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  root_path: z.string(),
  policy_json: z.string(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
}) satisfies z.ZodType<WorkspaceRow>;

function decodeRow<T>(table: string, schema: z.ZodType<T>, input: unknown): T {
  const parsed = decode(schema, input);
  if (parsed.ok) return parsed.value;
  const issue = parsed.issues[0];
  const columnName = issue && issue.path.length > 0 ? issue.path.join(".") : "(row)";
  throw new ConductorError("internal", `${table}.${columnName}: ${issue?.message ?? "invalid row"}`);
}

export function decodePlanRow(input: unknown): PlanRow {
  return decodeRow("plans", planRowSchema, input);
}

export function decodePlanRows(input: unknown): PlanRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "plans.(rows): expected an array");
  return input.map((entry) => decodePlanRow(entry));
}

export function decodeStepRow(input: unknown): StepRow {
  return decodeRow("steps", stepRowSchema, input);
}

export function decodeStepRows(input: unknown): StepRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "steps.(rows): expected an array");
  return input.map((entry) => decodeStepRow(entry));
}

export function decodeRunRow(input: unknown): RunRow {
  return decodeRow("runs", runRowSchema, input);
}

export function decodeRunRows(input: unknown): RunRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "runs.(rows): expected an array");
  return input.map((entry) => decodeRunRow(entry));
}

export function decodeSessionRow(input: unknown): SessionRow {
  return decodeRow("sessions", sessionRowSchema, input);
}

export function decodeSessionRows(input: unknown): SessionRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "sessions.(rows): expected an array");
  return input.map((entry) => decodeSessionRow(entry));
}

export function decodeWorkspaceRow(input: unknown): WorkspaceRow {
  return decodeRow("workspaces", workspaceRowSchema, input);
}

export function decodeWorkspaceRows(input: unknown): WorkspaceRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "workspaces.(rows): expected an array");
  return input.map((entry) => decodeWorkspaceRow(entry));
}
