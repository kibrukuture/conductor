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
