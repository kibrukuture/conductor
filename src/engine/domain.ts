// The engine domain is split by the state it owns; this is the public surface.

export { appendAttempt, completeVerification } from "#src/engine/domain/attempts.ts";
export { audit, transition } from "#src/engine/domain/audit.ts";
export {
  alignBudgetLimits,
  chargeBudget,
  checkBudget,
  ensureBudget,
  getBudgetByScope,
  listBudgets,
  recordBudgetLedger,
  setBudgetLimits,
} from "#src/engine/domain/budget.ts";
export { blockFinish, failFinish, readGateDetail, syncFinishBase } from "#src/engine/domain/finish-outcome.ts";
export { type MemoryRow, recall, remember } from "#src/engine/domain/memory.ts";
export {
  claimOutbox,
  completeOutbox,
  deadLetterOutbox,
  enqueueOutbox,
  getIntegrationCursor,
  markOutboxCancelled,
  recoverOutbox,
  retryOutbox,
  setIntegrationCursor,
} from "#src/engine/domain/outbox.ts";
export { advancePlanReadiness, refreshReadySteps, releaseDependentSteps } from "#src/engine/domain/plan-readiness.ts";
export { createPlanningRequest, getPlanningRequest, updatePlanningRequest } from "#src/engine/domain/planning.ts";
export {
  activatePlan,
  addPlanStep,
  blockStep,
  cancelPlan,
  cancelSteps,
  createPlan,
  evaluatePlan,
  pausePlan,
  recordFinishAttempt,
  recordFinishDetails,
  recordFinishGate,
  recordFinishMerge,
  recordFinishNoChange,
  recordFinishWaiting,
  recoverSubmittedPlans,
  requestFinalCheck,
  resumePlan,
  setPlanFinishStatus,
  submitPlan,
  unblockStep,
} from "#src/engine/domain/plans.ts";
export { indexFor, type SearchHit, sanitizeFtsQuery, searchIndex } from "#src/engine/domain/search.ts";
export { getTask, listTasks, setTaskStatus, upsertTask } from "#src/engine/domain/tasks.ts";
export type { ApprovalRow, ApprovalStatus, PlanningRequestRow, TaskRow } from "#src/engine/domain/types.ts";
export {
  getWorkspace,
  getWorkspaceByRoot,
  listWorkspaces,
  recordClassification,
} from "#src/engine/domain/workspace.ts";
