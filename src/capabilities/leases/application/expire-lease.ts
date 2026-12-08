import type { Database } from "bun:sqlite";
import {
  markLeaseReleased,
  selectExpiredLeases,
  updateLeaseHeartbeat,
} from "#src/capabilities/leases/application/lease-store.ts";
import type { HeartbeatLeaseInput, LeaseRow } from "#src/capabilities/leases/domain/workspace-lease.ts";
import { tx } from "#src/shared/db.ts";

/** Extends a live lease held by this owner. */
export function heartbeatLease(db: Database, input: HeartbeatLeaseInput): boolean {
  return updateLeaseHeartbeat(db, {
    leaseId: input.leaseId,
    ownerId: input.ownerId,
    now: input.now,
    expiresAt: input.now + input.ttlMs,
  });
}

/** Releases every expired lease and returns the rows that were released. */
export function expireLeases(db: Database, now: number): LeaseRow[] {
  return tx(db, () => {
    const expired = selectExpiredLeases(db, now);
    for (const lease of expired) markLeaseReleased(db, lease.id, now);
    return expired;
  });
}
