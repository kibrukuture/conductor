import type { Database } from "bun:sqlite";
import { ulid } from "../../../shared/core";
import type { LeaseRow } from "../domain/workspace-lease";

export function selectActiveLease(db: Database, sessionId: string): LeaseRow | null {
  return (
    (db
      .query("SELECT * FROM leases WHERE session_id = ? AND released_at IS NULL ORDER BY acquired_at DESC LIMIT 1")
      .get(sessionId) as LeaseRow | null) ?? null
  );
}

export function insertLease(
  db: Database,
  input: { sessionId: string; ownerId: string; now: number; expiresAt: number },
): LeaseRow {
  const id = ulid();
  db.query(
    `INSERT INTO leases (id, session_id, owner_id, acquired_at, heartbeat_at, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.sessionId, input.ownerId, input.now, input.now, input.expiresAt, input.now, input.now);
  return db.query("SELECT * FROM leases WHERE id = ?").get(id) as LeaseRow;
}

export function markLeaseReleased(db: Database, leaseId: string, now: number): boolean {
  return (
    db
      .query("UPDATE leases SET released_at = ?, updated_at = ? WHERE id = ? AND released_at IS NULL")
      .run(now, now, leaseId).changes === 1
  );
}

export function updateLeaseHeartbeat(
  db: Database,
  input: { leaseId: string; ownerId: string; now: number; expiresAt: number },
): boolean {
  const result = db
    .query(
      `UPDATE leases SET heartbeat_at = ?, expires_at = ?, updated_at = ?
       WHERE id = ? AND owner_id = ? AND released_at IS NULL AND expires_at > ?`,
    )
    .run(input.now, input.expiresAt, input.now, input.leaseId, input.ownerId, input.now);
  return result.changes === 1;
}

export function selectExpiredLeases(db: Database, now: number): LeaseRow[] {
  return db.query("SELECT * FROM leases WHERE released_at IS NULL AND expires_at <= ?").all(now) as LeaseRow[];
}
