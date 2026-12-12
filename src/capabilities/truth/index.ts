export {
  authorizeGateChange,
  checkGateApproval,
  type GateApprovalCheck,
  type GateApprovalRequest,
  gateApprovalId,
  requestGateApproval,
} from "#src/capabilities/approvals/index.ts";
export type { GitHubMergePortOptions } from "#src/capabilities/truth/adapters/github-merge-port.ts";
export { GitHubMergePort } from "#src/capabilities/truth/adapters/github-merge-port.ts";
export {
  finishPortsFor,
  hasOrigin,
  LocalPlanRepo,
} from "#src/capabilities/truth/adapters/local-finish.ts";
export {
  CHECKS_APPEAR_MS,
  GitHubPullRequestPort,
  GitPlanRepo,
  pullRequestGate,
} from "#src/capabilities/truth/adapters/plan-pr.ts";
export type {
  AutoMergeFailure,
  AutoMergeOutcome,
  AutoMergeRequest,
  CheckFacts,
  MergePort,
  MergeProtection,
  PullRequestFacts,
  ReviewFacts,
} from "#src/capabilities/truth/application/auto-merge.ts";
export { autoMerge } from "#src/capabilities/truth/application/auto-merge.ts";
export {
  createPlanBranch,
  ensurePlanBranch,
} from "#src/capabilities/truth/application/branch/plan-create.ts";
export {
  ensureProjectRepository,
  type ProjectRepositoryResult,
} from "#src/capabilities/truth/application/branch/project-repository.ts";
export {
  autosquashArgs,
  changeId,
  commitMessage,
  fixupArgs,
  fixupMessage,
  isFixup,
  parseTrailers,
  planBranch,
  validateCommit,
  validateGateChanges,
  validateHistory,
} from "#src/capabilities/truth/application/commit-graph.ts";
export type {
  ConflictFailure,
  ConflictModel,
  ConflictOutcome,
  ConflictRequest,
} from "#src/capabilities/truth/application/conflict-resolver.ts";
export { resolveConflicts } from "#src/capabilities/truth/application/conflict-resolver.ts";
export { captureEvidence, readEvidenceManifest } from "#src/capabilities/truth/application/evidence.ts";
export type {
  CommitOutcome,
  CommitRequest,
  GitChange,
  GitPolicy,
  PushOutcome,
  PushRequest,
  SecretFinding,
} from "#src/capabilities/truth/application/git-policy.ts";
export {
  commitStep,
  pushPlanBranch,
  readGitChanges,
  scanSecrets,
  shouldCommit,
  shouldPush,
} from "#src/capabilities/truth/application/git-policy.ts";
export type { LandFailure, LandOutcome, LandRequest } from "#src/capabilities/truth/application/land-plan.ts";
export { landPlan } from "#src/capabilities/truth/application/land-plan.ts";
export {
  type LegacyPlanResult,
  type LegacyRepairOptions,
  type LegacyRepairReport,
  repairLegacyUnverified,
} from "#src/capabilities/truth/application/legacy-repair.ts";
export type {
  CalibrationCase,
  CalibrationCaseReport,
  CalibrationCheck,
  CalibrationCheckOptions,
  CalibrationOptions,
  CalibrationReport,
} from "#src/capabilities/truth/application/merge-calibration.ts";
export {
  calibrateReferee,
  calibrationPath,
  checkCalibration,
  planCommitCases,
  readCalibration,
  requireCalibration,
  seededCases,
  writeCalibration,
} from "#src/capabilities/truth/application/merge-calibration.ts";
export type { DiffChunk } from "#src/capabilities/truth/application/merge-diff.ts";
export { splitMergeDiff } from "#src/capabilities/truth/application/merge-diff.ts";
export type {
  CritiqueReply,
  MergeCheck,
  MergeFacts,
  MergeFinding,
  MergeModel,
  MergeReviewOptions,
  MergeSecret,
  MergeVerdict,
  ReviewFinding,
  ReviewReply,
} from "#src/capabilities/truth/application/merge-referee.ts";
export {
  buildCritiquePrompt,
  buildReviewPrompt,
  GATE_PATHS,
  hardFindings,
  reviewMerge,
  reviewMergeChunks,
} from "#src/capabilities/truth/application/merge-referee.ts";
export type {
  PlanBranchDeleteRequest,
  PlanBranchEnsureRequest,
  PlanBranchRecord,
  PlanBranchRefreshRequest,
  PlanBranchRefreshResult,
  PlanBranchRequest,
  PlanBranchState,
} from "#src/capabilities/truth/application/plan-branch.ts";
export {
  checkPlanBranch,
  commitIdentityArgs,
  deletePlanBranch,
  git,
  mainBranch,
  readPlanBranch,
  refreshPlanBranch,
  resolveBase,
} from "#src/capabilities/truth/application/plan-branch.ts";
export type {
  FinishFailure,
  FinishOutcome,
  FinishPullRequestPort,
  FinishRepo,
  FinishRequest,
  OpenPullRequest,
} from "#src/capabilities/truth/application/plan-finish.ts";
export { type FinishPorts, finishPlan } from "#src/capabilities/truth/application/plan-finish.ts";
export { reconcileTruth } from "#src/capabilities/truth/application/reconcile.ts";
export { type RepairStepFacts, rebindStepFromTrailer } from "#src/capabilities/truth/application/repair.ts";
export type { TruthChainIssue, TruthEventInput } from "#src/capabilities/truth/application/truth-log.ts";
export {
  appendTruthEvent,
  canonicalJson,
  truthHead,
  verifyTruthChain,
} from "#src/capabilities/truth/application/truth-log.ts";
export type { CommitRecord, HistoryIssue, StepCommitInput } from "#src/capabilities/truth/domain/commit-graph.ts";
export type {
  EvidenceArtifact,
  EvidenceBundle,
  EvidenceCommandResult,
  EvidenceCommandSpec,
  EvidenceManifest,
  EvidenceOptions,
  EvidenceStream,
} from "#src/capabilities/truth/domain/evidence.ts";
export { finishRetryDelayMs } from "#src/capabilities/truth/domain/finish.ts";
export type {
  FindingReason,
  TruthCandidate,
  TruthFinding,
  TruthOptions,
  TruthReport,
} from "#src/capabilities/truth/domain/reconcile.ts";
export { isGateFile, PROTECTED_GATE_FILES } from "#src/shared/gates.ts";
