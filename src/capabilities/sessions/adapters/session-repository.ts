import type { Database } from "bun:sqlite";
import type { SessionMode, SessionRow } from "#src/capabilities/sessions/domain/session.ts";
import { decodeSessionRow, decodeSessionRows } from "#src/engine/row-decoders.ts";
import { mustExist, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export function upsertSession(
  db: Database,
  input: {
    workspaceId: string;
    runtime: string;
    runtimeSessionId: string;
    mode?: SessionMode | undefined;
    now: number;
  },
): SessionRow {
  return tx(db, () => {
    const raw = db
      .query("SELECT * FROM sessions WHERE runtime = ? AND runtime_session_id = ?")
      .get(input.runtime, input.runtimeSessionId);
    if (raw !== null) return decodeSessionRow(raw);
    const id = ulid();
    db.query(
      `INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.workspaceId, input.runtime, input.runtimeSessionId, input.mode ?? "auto", input.now, input.now);
    return mustExist(getSession(db, id), "row");
  });
}

export function getSession(db: Database, id: string): SessionRow | null {
  const raw = db.query("SELECT * FROM sessions WHERE id = ?").get(id);
  return raw === null ? null : decodeSessionRow(raw);
}

export function listSessions(db: Database, workspaceId?: string): SessionRow[] {
  if (workspaceId) {
    return decodeSessionRows(
      db.query("SELECT * FROM sessions WHERE workspace_id = ? ORDER BY created_at").all(workspaceId),
    );
  }
  return decodeSessionRows(db.query("SELECT * FROM sessions ORDER BY created_at").all());
}

export function setSessionMode(db: Database, sessionId: string, mode: SessionMode, now: number): SessionRow {
  db.query("UPDATE sessions SET mode = ?, updated_at = ? WHERE id = ?").run(mode, now, sessionId);
  return mustExist(getSession(db, sessionId), "row");
}

export function markSessionAttached(db: Database, sessionId: string, now: number): void {
  db.query("UPDATE sessions SET attached_at = ?, detached_at = NULL, updated_at = ? WHERE id = ?").run(
    now,
    now,
    sessionId,
  );
}

export function markSessionDetached(db: Database, sessionId: string, now: number): void {
  db.query("UPDATE sessions SET detached_at = ?, updated_at = ? WHERE id = ?").run(now, now, sessionId);
}
