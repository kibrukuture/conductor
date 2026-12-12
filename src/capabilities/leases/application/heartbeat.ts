import type { Database } from "bun:sqlite";
import { heartbeatLease } from "#src/capabilities/leases/application/expire-lease.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { checkedRows, idRowSchema } from "#src/shared/schema.ts";

/** Refreshes the leases this process owns so another process cannot take them. */
export function heartbeatOwnedLeases(db: Database, ownerId: string, ttlMs: number, now: number): number {
  const rows = checkedRows(
    idRowSchema,
    db.query("SELECT * FROM leases WHERE owner_id = ? AND released_at IS NULL").all(ownerId),
  );
  let beat = 0;
  for (const row of rows) {
    if (heartbeatLease(db, { leaseId: row.id, ownerId, ttlMs, now })) beat++;
  }
  return beat;
}
