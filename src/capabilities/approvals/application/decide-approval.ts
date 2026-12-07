import type { Database } from "bun:sqlite";
import { type ApprovalRow, type ApprovalStatus, audit } from "../../../domain";
import { ConductorError } from "../../../shared/core";
import { selectApproval, selectApprovals, updateDecision, updateExpired } from "../adapters/approval-repository";

export function getApproval(db: Database, id: string): ApprovalRow | null {
  return selectApproval(db, id);
}

export function listApprovals(db: Database, status?: ApprovalStatus): ApprovalRow[] {
  return selectApprovals(db, status);
}

export function decideApproval(
  db: Database,
  input: { id: string; decision: "approved" | "denied"; decidedBy: string; reason?: string; now: number },
): ApprovalRow {
  if (!updateDecision(db, input)) {
    throw new ConductorError("conflict", "approval is not pending or has expired");
  }
  audit(db, input.now, input.decidedBy, `approval.${input.decision}`, "approval", input.id, undefined, {
    reason: input.reason,
  });
  return selectApproval(db, input.id)!;
}

export function expireApprovals(db: Database, now: number): number {
  return updateExpired(db, now);
}
