import type { Database } from "bun:sqlite";
import type { ClassificationDecision, SessionRow } from "#src/capabilities/sessions/domain/session.ts";
import { sessionRowSchema } from "#src/capabilities/sessions/domain/session.ts";
import type { WorkspaceRow } from "#src/engine/domain/types.ts";
import { decodeWorkspaceRow, decodeWorkspaceRows } from "#src/engine/row-decoders.ts";
import { mustExist, toJson } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

export function getWorkspace(db: Database, id: string): WorkspaceRow | null {
  const raw = db.query("SELECT * FROM workspaces WHERE id = ?").get(id);
  return raw === null ? null : decodeWorkspaceRow(raw);
}

export function getWorkspaceByRoot(db: Database, rootPath: string): WorkspaceRow | null {
  const raw = db.query("SELECT * FROM workspaces WHERE root_path = ?").get(rootPath);
  return raw === null ? null : decodeWorkspaceRow(raw);
}

export function listWorkspaces(db: Database): WorkspaceRow[] {
  return decodeWorkspaceRows(db.query("SELECT * FROM workspaces ORDER BY created_at").all());
}

// ------------------------------------------------------------------ sessions

export function recordClassification(
  db: Database,
  sessionId: string,
  input: {
    score: number;
    reasons: unknown;
    decision: ClassificationDecision;
    requestHash: string;
    classifierVersion: string;
    now: number;
  },
): SessionRow {
  db.query(
    `UPDATE sessions SET classification_score = ?, classification_reasons_json = ?, classification_decision = ?,
       classification_request_hash = ?, classifier_version = ?, classified_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    input.score,
    toJson(input.reasons),
    input.decision,
    input.requestHash,
    input.classifierVersion,
    input.now,
    input.now,
    sessionId,
  );
  return mustExist(
    checkedRow(sessionRowSchema, db.query("SELECT * FROM sessions WHERE id = ?").get(sessionId)),
    "session",
  );
}

// --------------------------------------------------------------------- plans
