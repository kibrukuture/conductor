import type { Database } from "bun:sqlite";
import { approvalRowSchema } from "#src/engine/domain/types.ts";
import type { ApprovalRow, ApprovalStatus } from "#src/engine/domain.ts";
import { decodeApprovalRow, decodeApprovalRows } from "#src/engine/row-decoders.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

export function insertApproval(
  db: Database,
  input: {
    id: string;
    sessionId: string | null;
    planId: string | null;
    stepId: string | null;
    runId: string | null;
    kind: string;
    payloadJson: string;
    channel: string;
    tokenHash: string | null;
    now: number;
    expiresAt: number;
  },
): ApprovalRow {
  db.query(
    `INSERT INTO approvals (id, session_id, plan_id, step_id, run_id, kind, payload_json, status, channel,
       token_hash, requested_at, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.sessionId,
    input.planId,
    input.stepId,
    input.runId,
    input.kind,
    input.payloadJson,
    input.channel,
    input.tokenHash,
    input.now,
    input.expiresAt,
    input.now,
    input.now,
  );
  return mustExist(selectApproval(db, input.id), "row");
}

export function selectApproval(db: Database, id: string): ApprovalRow | null {
  const raw = db.query("SELECT * FROM approvals WHERE id = ?").get(id);
  return raw === null ? null : decodeApprovalRow(raw);
}

export function selectApprovals(db: Database, status?: ApprovalStatus): ApprovalRow[] {
  if (status)
    return decodeApprovalRows(db.query("SELECT * FROM approvals WHERE status = ? ORDER BY requested_at").all(status));
  return decodeApprovalRows(db.query("SELECT * FROM approvals ORDER BY requested_at").all());
}

export function updateDecision(
  db: Database,
  input: { id: string; decision: "approved" | "denied"; decidedBy: string; reason?: string | undefined; now: number },
): boolean {
  return (
    db
      .query(
        `UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, reason = ?, updated_at = ?
         WHERE id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(input.decision, input.now, input.decidedBy, input.reason ?? null, input.now, input.id, input.now).changes ===
    1
  );
}

export function updateExpired(db: Database, now: number): number {
  return db
    .query("UPDATE approvals SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?")
    .run(now, now).changes;
}

export function selectByTokenHash(db: Database, tokenHash: string, now: number): ApprovalRow | null {
  return (
    checkedRow(
      approvalRowSchema,
      db
        .query("SELECT * FROM approvals WHERE token_hash = ? AND status IN ('pending','approved') AND expires_at > ?")
        .get(tokenHash, now),
    ) ?? null
  );
}

export function clearTokenHash(db: Database, id: string, now: number): void {
  db.query("UPDATE approvals SET token_hash = NULL, updated_at = ? WHERE id = ?").run(now, id);
}
