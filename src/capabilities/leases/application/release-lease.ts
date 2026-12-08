import type { Database } from "bun:sqlite";
import { markLeaseReleased, selectActiveLease } from "#src/capabilities/leases/application/lease-store.ts";
import type { LeaseRow } from "#src/capabilities/leases/domain/workspace-lease.ts";

/** The live lease for a session, if any. */
export function getActiveLease(db: Database, sessionId: string): LeaseRow | null {
  return selectActiveLease(db, sessionId);
}

/** Releases a lease. Returns false when it was already released. */
export function releaseLease(db: Database, leaseId: string, now: number): boolean {
  return markLeaseReleased(db, leaseId, now);
}

/** True when this owner holds an unexpired lease for the session. */
export function ownsLease(db: Database, sessionId: string, ownerId: string, now: number): boolean {
  const lease = selectActiveLease(db, sessionId);
  return !!lease && lease.owner_id === ownerId && lease.expires_at > now;
}
