import type { StepStatus } from "#src/capabilities/plans/domain/plan.ts";

/**
 * The step status contract. STEP_STATUSES is the exact list in the steps
 * CHECK constraint. STEP_EXITS gives every state a guarded exit, so no
 * recovery path can strand a step. cancelled is the one intentional terminal:
 * an owner cancellation is not reopened by an automatic repair.
 */
export const STEP_STATUSES: readonly StepStatus[] = [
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
];

export const STEP_EXITS: Readonly<Record<StepStatus, readonly StepStatus[]>> = {
  pending: ["ready", "blocked", "cancelled"],
  ready: ["running", "blocked", "cancelled"],
  running: ["verifying", "ready", "repairing", "blocked", "done", "cancelled"],
  verifying: ["done", "repairing", "blocked", "unverified", "cancelled"],
  done: ["stale", "unverified"],
  repairing: ["running", "blocked", "ready", "cancelled"],
  blocked: ["ready", "repairing", "cancelled"],
  cancelled: [],
  stale: ["done", "pending", "ready", "blocked", "cancelled"],
  unverified: ["done", "pending", "ready", "blocked", "cancelled"],
};
