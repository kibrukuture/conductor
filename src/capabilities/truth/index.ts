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
export type {
  MergeCapsMeasureRequest,
  MergeCapsMeasurement,
} from "#src/capabilities/truth/application/merge-caps.ts";
export {
  measureMergeCaps,
  summarizeMergeCaps,
} from "#src/capabilities/truth/application/merge-caps.ts";
export type {
  MergeCapLevel,
  MergeCapName,
  MergeCapReading,
  MergeCapsFacts,
  MergeCapsPolicy,
  MergeCapsReport,
} from "#src/capabilities/truth/domain/merge-caps.ts";
export { evaluateMergeCaps, MERGE_CAPS_POLICY } from "#src/capabilities/truth/domain/merge-caps.ts";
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
  PlanBranchRequest,
  PlanBranchState,
} from "#src/capabilities/truth/application/plan-branch.ts";
export {
  checkPlanBranch,
  createPlanBranch,
  deletePlanBranch,
  ensurePlanBranch,
  readPlanBranch,
} from "#src/capabilities/truth/application/plan-branch.ts";
export { reconcileTruth } from "#src/capabilities/truth/application/reconcile.ts";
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
export type {
  FindingReason,
  TruthCandidate,
  TruthFinding,
  TruthOptions,
  TruthReport,
} from "#src/capabilities/truth/domain/reconcile.ts";
export { isGateFile, PROTECTED_GATE_FILES } from "#src/shared/gates.ts";
