export {
  countRunningRuns,
  countRunningRunsForWorkspace,
  finishRun,
  finishRunCancelled,
  finishRunFailed,
  finishRunSucceeded,
  finishRunUncertain,
  getActiveRunForSession,
  getLatestRunForStep,
  getRun,
  listRuns,
  markRunRunning,
  startStepAttempt,
} from "#src/capabilities/runs/adapters/run-repository.ts";
export type { BindingRequest, BindingResult } from "#src/capabilities/runs/application/binding.ts";
export { assertStepBound, recordRunBinding } from "#src/capabilities/runs/application/binding.ts";
export { ensureDayBudget } from "#src/capabilities/runs/application/budget.ts";
export { dispatchReadySteps, startStep } from "#src/capabilities/runs/application/dispatch.ts";
export type {
  BlockedRecord,
  DispatchCheck,
  DispatchDecision,
  DispatchExplanation,
  DispatchFacts,
  DispatchGate,
  PreflightFacts,
} from "#src/capabilities/runs/application/dispatch-diagnostics.ts";
export {
  clearDispatchBlocked,
  dispatchTrace,
  explainDispatch,
  preflightDispatch,
  readDispatchBlocked,
  reapStaleThreads,
  recordDispatchBlocked,
} from "#src/capabilities/runs/application/dispatch-diagnostics.ts";
export { dispatchStep } from "#src/capabilities/runs/application/dispatch-step.ts";
export { resolveTarget } from "#src/capabilities/runs/application/dispatch-target.ts";
export { captureRunFileChanges, type FileChangeKind } from "#src/capabilities/runs/application/file-changes.ts";
export { refusedGateChange } from "#src/capabilities/runs/application/gate-guard.ts";
export { pollRuntime } from "#src/capabilities/runs/application/poll.ts";
export {
  type InterruptRecoveryReport,
  type RecoveryReport,
  reapStalledRuns,
  reapTimedOutRuns,
  reconcileStaleRuns,
  reconcileUncertain,
  recover,
  recoverInterruptedAttempts,
} from "#src/capabilities/runs/application/recovery.ts";
export { resolveRun } from "#src/capabilities/runs/application/resolve-run.ts";
export {
  RUNTIME_FAILURE_LIMIT,
  RUNTIME_PAUSE_WAIT_MS,
  type RuntimeFailedRun,
  type RuntimeSettlementHost,
  readRuntimePause,
  resumeRuntimePauses,
  settleRuntimeFailure,
} from "#src/capabilities/runs/application/runtime-settlement.ts";
export { settleRunUsage } from "#src/capabilities/runs/application/settlement.ts";
export { playSounds, type SoundHost } from "#src/capabilities/runs/application/sound.ts";
export { type TickHost, TickLoop, type TickResult } from "#src/capabilities/runs/application/tick.ts";
export { inCheckoutOf } from "#src/capabilities/runs/application/work/commit-checkout.ts";
export { snapshotCommit } from "#src/capabilities/runs/application/work/step-work.ts";
export {
  claimedWorktrees,
  claimWorktree,
  createRunWorktree,
  createStepWorktree,
  deleteRunWorktree,
  listWorktrees,
  mergeRunWorktree,
  reapOrphanWorktrees,
  reapWorktrees,
} from "#src/capabilities/runs/application/worktree.ts";
export type { RunRow, RunStatus, TruthEventRow } from "#src/capabilities/runs/domain/run.ts";
export type {
  MergeFailure,
  MergeKind,
  MergeOutcome,
  MergeRequest,
  WorktreeRecord,
  WorktreeRequest,
} from "#src/capabilities/runs/domain/worktree.ts";
