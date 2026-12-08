import type { Database } from "bun:sqlite";
import {
  selectApproval,
  selectApprovals,
  updateDecision,
  updateExpired,
} from "#src/capabilities/approvals/application/approval-store.ts";
import { type ApprovalRow, type ApprovalStatus, audit } from "#src/engine/domain.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";

export function getApproval(db: Database, id: string): ApprovalRow | null {
  return selectApproval(db, id);
}

export function listApprovals(db: Database, status?: ApprovalStatus): ApprovalRow[] {
  return selectApprovals(db, status);
}

export function decideApproval(
  db: Database,
  input: { id: string; decision: "approved" | "denied"; decidedBy: string; reason?: string | undefined; now: number },
): ApprovalRow {
  if (!updateDecision(db, input)) {
    throw new ConductorError("conflict", "approval is not pending or has expired");
  }
  audit(db, input.now, input.decidedBy, `approval.${input.decision}`, "approval", input.id, undefined, {
    reason: input.reason,
  });
  return mustExist(selectApproval(db, input.id), "row");
}

export function expireApprovals(db: Database, now: number): number {
  return updateExpired(db, now);
}
