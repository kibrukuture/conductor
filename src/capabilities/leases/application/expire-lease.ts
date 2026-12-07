import type { Database } from "bun:sqlite";
import { tx } from "../../../shared/db";
import type { HeartbeatLeaseInput, LeaseRow } from "../domain/workspace-lease";
import { markLeaseReleased, selectExpiredLeases, updateLeaseHeartbeat } from "./lease-store";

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
