export {
  type ApprovalHost,
  consumeToken,
  issueApprovalToken,
  notifyApproval,
  requestApproval,
  requireDestructive,
} from "#src/capabilities/approvals/application/approval-flow.ts";
export { type AutoDecideHost, autoDecideApprovals } from "#src/capabilities/approvals/application/auto-decide.ts";
export { consumeApprovalToken } from "#src/capabilities/approvals/application/consume-approval-token.ts";
export { createApproval } from "#src/capabilities/approvals/application/create-approval.ts";
export {
  decideApproval,
  expireApprovals,
  getApproval,
  listApprovals,
} from "#src/capabilities/approvals/application/decide-approval.ts";
export {
  authorizeGateChange,
  checkGateApproval,
  type GateApprovalCheck,
  type GateApprovalRequest,
  gateApprovalId,
  requestGateApproval,
} from "#src/capabilities/approvals/application/gate-approval.ts";
export {
  type GateDiff,
  type GateDiffRequest,
  readGateDiff,
  type WeakenedFile,
} from "#src/capabilities/approvals/application/gate-diff.ts";
export { gateWeakening } from "#src/capabilities/approvals/application/gate-weakening.ts";
export { isGateFile, PROTECTED_GATE_FILES } from "#src/shared/gates.ts";
