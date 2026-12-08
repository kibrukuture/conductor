import type { Database } from "bun:sqlite";
import type { LeaseRow } from "#src/capabilities/leases/domain/workspace-lease.ts";
import { decodeLeaseRow, decodeLeaseRows } from "#src/engine/row-decoders.ts";
import { ulid } from "#src/shared/core.ts";

export function selectActiveLease(db: Database, sessionId: string): LeaseRow | null {
  const raw = db
    .query("SELECT * FROM leases WHERE session_id = ? AND released_at IS NULL ORDER BY acquired_at DESC LIMIT 1")
    .get(sessionId);
  return raw === null ? null : decodeLeaseRow(raw);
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
  return decodeLeaseRow(db.query("SELECT * FROM leases WHERE id = ?").get(id));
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
  const change = db
    .query(
      `UPDATE leases SET heartbeat_at = ?, expires_at = ?, updated_at = ?
       WHERE id = ? AND owner_id = ? AND released_at IS NULL AND expires_at > ?`,
    )
    .run(input.now, input.expiresAt, input.now, input.leaseId, input.ownerId, input.now);
  return change.changes === 1;
}

export function selectExpiredLeases(db: Database, now: number): LeaseRow[] {
  return decodeLeaseRows(db.query("SELECT * FROM leases WHERE released_at IS NULL AND expires_at <= ?").all(now));
}
