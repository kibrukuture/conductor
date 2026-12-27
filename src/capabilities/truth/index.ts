export {
  authorizeGateChange,
  checkGateApproval,
  type GateApprovalCheck,
  type GateApprovalRequest,
  gateApprovalId,
  requestGateApproval,
} from "#src/capabilities/approvals/index.ts";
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
export { captureEvidence, readEvidenceManifest } from "#src/capabilities/truth/application/evidence.ts";
export type {
  CommitOutcome,
  CommitRequest,
  GitChange,
  PushOutcome,
  PushRequest,
  SecretFinding,
} from "#src/capabilities/truth/application/git-policy.ts";
export {
  commitStep,
  pushPlanBranch,
  readGitChanges,
  scanSecrets,
} from "#src/capabilities/truth/application/git-policy.ts";
export {
  type LegacyPlanResult,
  type LegacyRepairOptions,
  type LegacyRepairReport,
  repairLegacyUnverified,
} from "#src/capabilities/truth/application/legacy-repair.ts";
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
  verifyAllTruth,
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
export { ensurePlanBranch } from "#src/capabilities/truth/application/branch/plan-create.ts";
