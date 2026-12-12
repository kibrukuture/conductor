import { z } from "zod";
import type {
  EffectHost,
  EffectKind,
  EffectLeaseRow,
  EffectOptions,
  EffectResult,
} from "#src/capabilities/effects/domain/effect.ts";
import { effectLeaseRowSchema } from "#src/capabilities/effects/domain/effect.ts";
import { audit } from "#src/engine/domain/audit.ts";
import { toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, jsonOr } from "#src/shared/schema.ts";

const effectFailureSchema = z.object({ reason: z.string() });

export type Claim<T> =
  | { readonly kind: "claimOutcome"; readonly lease: EffectLeaseRow }
  | { readonly kind: "busy" }
  | { readonly kind: "replay"; readonly replayOutcome: EffectResult<T> };

export function activeLease(db: EffectHost["db"], kind: EffectKind, entityId: string): EffectLeaseRow | null {
  return checkedRow(
    effectLeaseRowSchema,
    db
      .query("SELECT * FROM effect_leases WHERE kind = ? AND entity_id = ? AND released_at IS NULL")
      .get(kind, entityId),
  );
}

function byKey(db: EffectHost["db"], idempotencyKey: string): EffectLeaseRow | null {
  return checkedRow(
    effectLeaseRowSchema,
    db.query("SELECT * FROM effect_leases WHERE idempotency_key = ?").get(idempotencyKey),
  );
}

function replayOf<T>(lease: EffectLeaseRow): EffectResult<T> {
  if (lease.status === "done") return { status: "done", outcome: null, attempt: lease.token, replayed: true };
  if (lease.status === "cancelled") return { status: "cancelled" };
  const failure = jsonOr(effectFailureSchema, lease.outcome_json, { reason: "failed" });
  return { status: "failed", reason: failure.reason, attempt: lease.token };
}

/**
 * Claims one effect for one entity. The claim is a guarded transaction: a live
 * row is busy, an expired row is taken over with token + 1, a done row with the
 * same idempotency key replays its recorded outcome.
 */
export function claim<T>(host: EffectHost, options: EffectOptions, now: number): Claim<T> {
  return tx(host.db, () => {
    const keyedLease = byKey(host.db, options.idempotencyKey);
    if (keyedLease) {
      if (keyedLease.status !== "active") return { kind: "replay", replayOutcome: replayOf<T>(keyedLease) };
      if (keyedLease.expires_at > now) return { kind: "busy" };
      const token = keyedLease.token + 1;
      host.db
        .query(
          `UPDATE effect_leases
           SET token = ?, owner = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?, updated_at = ?
           WHERE id = ? AND token = ? AND status = 'active'`,
        )
        .run(token, host.owner, now, now, now + options.ttlMs, now, keyedLease.id, keyedLease.token);
      return {
        kind: "claimOutcome",
        lease: {
          ...keyedLease,
          token,
          owner: host.owner,
          acquired_at: now,
          heartbeat_at: now,
          expires_at: now + options.ttlMs,
          updated_at: now,
        },
      };
    }

    const liveLease = activeLease(host.db, options.kind, options.entityId);
    if (liveLease) {
      if (liveLease.expires_at > now) return { kind: "busy" };
      const token = liveLease.token + 1;
      host.db
        .query(
          `UPDATE effect_leases
           SET idempotency_key = ?, token = ?, owner = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?, updated_at = ?
           WHERE id = ? AND token = ? AND status = 'active'`,
        )
        .run(
          options.idempotencyKey,
          token,
          host.owner,
          now,
          now,
          now + options.ttlMs,
          now,
          liveLease.id,
          liveLease.token,
        );
      return {
        kind: "claimOutcome",
        lease: {
          ...liveLease,
          idempotency_key: options.idempotencyKey,
          token,
          owner: host.owner,
          acquired_at: now,
          heartbeat_at: now,
          expires_at: now + options.ttlMs,
          updated_at: now,
        },
      };
    }

    const lease: EffectLeaseRow = {
      id: ulid(now),
      kind: options.kind,
      entity_id: options.entityId,
      owner: host.owner,
      token: 1,
      acquired_at: now,
      heartbeat_at: now,
      expires_at: now + options.ttlMs,
      released_at: null,
      status: "active",
      idempotency_key: options.idempotencyKey,
      outcome_json: null,
      created_at: now,
      updated_at: now,
    };
    host.db
      .query(
        `INSERT INTO effect_leases
         (id, kind, entity_id, owner, token, acquired_at, heartbeat_at, expires_at, released_at,
          status, idempotency_key, outcome_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?, NULL, ?, ?)`,
      )
      .run(
        lease.id,
        lease.kind,
        lease.entity_id,
        lease.owner,
        lease.token,
        lease.acquired_at,
        lease.heartbeat_at,
        lease.expires_at,
        lease.idempotency_key,
        lease.created_at,
        lease.updated_at,
      );
    return { kind: "claimOutcome", lease };
  });
}

/** Writes the terminal state only when this owner still holds the lease. */
export function finish(
  host: EffectHost,
  lease: EffectLeaseRow,
  status: "done" | "failed" | "cancelled",
  outcome: unknown,
  now: number,
): boolean {
  return tx(host.db, () => {
    const clearKey = status === "done" ? "" : ", idempotency_key = NULL";
    const changed = host.db
      .query(
        `UPDATE effect_leases
         SET status = ?, released_at = ?, outcome_json = ?${clearKey}, updated_at = ?
         WHERE id = ? AND token = ? AND status = 'active' AND released_at IS NULL`,
      )
      .run(status, now, toJson(outcome), now, lease.id, lease.token).changes;
    return changed === 1;
  });
}

export function backoffMs(attempt: number): number {
  const base = 25;
  const cap = 2_000;
  return Math.min(cap, base * 2 ** (attempt - 1)) * Math.random();
}

/** Cancels the live effect for an entity. The owner's next write is fenced. */
export function cancelEffect(host: EffectHost, kind: EffectKind, entityId: string): boolean {
  return tx(host.db, () => {
    const lease = activeLease(host.db, kind, entityId);
    if (lease?.status !== "active") return false;
    const now = host.now();
    const changed = host.db
      .query(
        `UPDATE effect_leases SET status = 'cancelled', released_at = ?, outcome_json = ?, updated_at = ?
         WHERE id = ? AND status = 'active' AND released_at IS NULL`,
      )
      .run(now, toJson({ reason: "cancelled" }), now, lease.id).changes;
    if (changed === 1) {
      audit(host.db, now, host.owner, "effect.cancelled", "effect", lease.id, undefined, {
        kind,
        entityId,
        token: lease.token,
      });
    }
    return changed === 1;
  });
}
