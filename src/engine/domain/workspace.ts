import type { Database } from "bun:sqlite";
import type { ClassificationDecision, SessionRow } from "#src/capabilities/sessions/domain/session.ts";
import { sessionRowSchema } from "#src/capabilities/sessions/domain/session.ts";
import type { WorkspaceRow } from "#src/engine/domain/types.ts";
import { decodeWorkspaceRow, decodeWorkspaceRows } from "#src/engine/row-decoders.ts";
import { mustExist, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

export function createWorkspace(
  db: Database,
  input: { name: string; rootPath: string; policy?: unknown; now: number },
): WorkspaceRow {
  const id = ulid();
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, input.name, input.rootPath, toJson(input.policy ?? {}), input.now, input.now);
  return mustExist(getWorkspace(db, id), "row");
}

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

export function recordContinuation(db: Database, sessionId: string, now: number): void {
  db.query(
    "UPDATE sessions SET continuation_count = continuation_count + 1, last_continuation_at = ?, updated_at = ? WHERE id = ?",
  ).run(now, now, sessionId);
}

// --------------------------------------------------------------------- plans
