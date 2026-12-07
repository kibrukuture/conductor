import type { Database } from "bun:sqlite";
import type { EventRow } from "#src/capabilities/events/domain/event.ts";

export function selectEvent(db: Database, id: string): EventRow | null {
  return (db.query("SELECT * FROM events WHERE id = ?").get(id) as EventRow | null) ?? null;
}

export function selectEvents(db: Database, limit = 100): EventRow[] {
  return db.query("SELECT * FROM events ORDER BY received_at DESC LIMIT ?").all(limit) as EventRow[];
}

export function selectEventByDedupeKey(db: Database, dedupeKey: string): EventRow {
  return db.query("SELECT * FROM events WHERE dedupe_key = ?").get(dedupeKey) as EventRow;
}

export function insertEventIfAbsent(
  db: Database,
  input: {
    id: string;
    source: string;
    sourceEventId: string;
    type: string;
    payloadJson: string;
    receivedAt: number;
    dedupeKey: string;
    sessionId: string | null;
    now: number;
  },
): number {
  return db
    .query(
      `INSERT OR IGNORE INTO events (id, source, source_event_id, type, payload_json, received_at, dedupe_key, status, session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    )
    .run(
      input.id,
      input.source,
      input.sourceEventId,
      input.type,
      input.payloadJson,
      input.receivedAt,
      input.dedupeKey,
      input.sessionId,
      input.now,
      input.now,
    ).changes;
}

export function markProcessed(db: Database, eventId: string, now: number): void {
  db.query("UPDATE events SET status = 'processed', processed_at = ?, updated_at = ? WHERE id = ?").run(
    now,
    now,
    eventId,
  );
}

export function markFailed(db: Database, eventId: string, error: string, now: number): void {
  db.query("UPDATE events SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?").run(error, now, eventId);
}
