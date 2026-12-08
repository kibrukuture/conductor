import type { Database } from "bun:sqlite";
import { insertLease, markLeaseReleased, selectActiveLease } from "#src/capabilities/leases/application/lease-store.ts";
import type { AcquireLeaseInput, LeaseRow } from "#src/capabilities/leases/domain/workspace-lease.ts";
import { tx } from "#src/shared/db.ts";

/** Acquires a lease unless one is still live; an expired lease is released first. */
export function acquireLease(db: Database, input: AcquireLeaseInput): LeaseRow | null {
  return tx(db, () => {
    const existing = selectActiveLease(db, input.sessionId);
    if (existing) {
      if (existing.expires_at > input.now) return null;
      markLeaseReleased(db, existing.id, input.now);
    }
    return insertLease(db, {
      sessionId: input.sessionId,
      ownerId: input.ownerId,
      now: input.now,
      expiresAt: input.now + input.ttlMs,
    });
  });
}
