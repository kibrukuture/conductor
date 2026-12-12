import type { z } from "zod";
import { type ArtifactRow, artifactRowSchema } from "#src/capabilities/artifacts/domain/artifact.ts";
import { type EventRow, eventRowSchema } from "#src/capabilities/events/domain/event.ts";
import { type LeaseRow, leaseRowSchema } from "#src/capabilities/leases/domain/workspace-lease.ts";
import { type PlanRow, planRowSchema, type StepRow, stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { type RunRow, runRowSchema } from "#src/capabilities/runs/domain/run.ts";
import { type SessionRow, sessionRowSchema } from "#src/capabilities/sessions/domain/session.ts";
import {
  type ApprovalRow,
  approvalRowSchema,
  type BudgetRow,
  budgetRowSchema,
  type MemoryRow,
  type ModelHealthRow,
  memoryRowSchema,
  modelHealthRowSchema,
  type WorkspaceRow,
  workspaceRowSchema,
} from "#src/engine/domain/types.ts";
import { ConductorError } from "#src/shared/core.ts";
import { decode } from "#src/shared/schema.ts";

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

export function decodeBudgetRow(input: unknown): BudgetRow {
  return decodeRow("budgets", budgetRowSchema, input);
}

export function decodeBudgetRows(input: unknown): BudgetRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "budgets.(rows): expected an array");
  return input.map((entry) => decodeBudgetRow(entry));
}

export function decodeApprovalRow(input: unknown): ApprovalRow {
  return decodeRow("approvals", approvalRowSchema, input);
}

export function decodeApprovalRows(input: unknown): ApprovalRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "approvals.(rows): expected an array");
  return input.map((entry) => decodeApprovalRow(entry));
}

export function decodeEventRow(input: unknown): EventRow {
  return decodeRow("events", eventRowSchema, input);
}

export function decodeEventRows(input: unknown): EventRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "events.(rows): expected an array");
  return input.map((entry) => decodeEventRow(entry));
}

export function decodeArtifactRow(input: unknown): ArtifactRow {
  return decodeRow("artifacts", artifactRowSchema, input);
}

export function decodeArtifactRows(input: unknown): ArtifactRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "artifacts.(rows): expected an array");
  return input.map((entry) => decodeArtifactRow(entry));
}

export function decodeLeaseRow(input: unknown): LeaseRow {
  return decodeRow("leases", leaseRowSchema, input);
}

export function decodeLeaseRows(input: unknown): LeaseRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "leases.(rows): expected an array");
  return input.map((entry) => decodeLeaseRow(entry));
}

export function decodeMemoryRow(input: unknown): MemoryRow {
  return decodeRow("memories", memoryRowSchema, input);
}

export function decodeMemoryRows(input: unknown): MemoryRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "memories.(rows): expected an array");
  return input.map((entry) => decodeMemoryRow(entry));
}

export function decodeModelHealthRow(input: unknown): ModelHealthRow {
  return decodeRow("model_health", modelHealthRowSchema, input);
}

export function decodeModelHealthRows(input: unknown): ModelHealthRow[] {
  if (!Array.isArray(input)) throw new ConductorError("internal", "model_health.(rows): expected an array");
  return input.map((entry) => decodeModelHealthRow(entry));
}
