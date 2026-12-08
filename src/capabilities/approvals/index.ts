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
  type GateApprovalCheck,
  type GateApprovalRequest,
  authorizeGateChange,
  checkGateApproval,
  gateApprovalId,
  requestGateApproval,
} from "#src/capabilities/approvals/application/gate-approval.ts";
export { PROTECTED_GATE_FILES, isGateFile } from "#src/shared/gates.ts";
