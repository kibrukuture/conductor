import { z } from "zod";
import { backoffMs, claim, finish } from "#src/capabilities/effects/application/effect-lease.ts";
import type {
  EffectContext,
  EffectHost,
  EffectOptions,
  EffectResult,
} from "#src/capabilities/effects/domain/effect.ts";
import { audit } from "#src/engine/domain/audit.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

const isCurrentRowSchema = z.object({ token: z.number(), status: z.string(), released_at: z.number().nullable() });

/**
 * Runs one long effect once per entity. The claim, fence, heartbeat, classifier,
 * retry, cancel and audit are the primitive; the caller supplies only the work.
 */
export async function withEffect<T>(
  host: EffectHost,
  options: EffectOptions,
  run: (context: EffectContext) => Promise<T>,
): Promise<EffectResult<T>> {
  const now = host.now();
  const claimOutcome = claim<T>(host, options, now);
  if (claimOutcome.kind === "busy") return { status: "busy" };
  if (claimOutcome.kind === "replay") return claimOutcome.replayOutcome;
  const lease = claimOutcome.lease;
  audit(host.db, now, host.owner, "effect.started", "effect", lease.id, undefined, {
    kind: options.kind,
    entityId: options.entityId,
    token: lease.token,
    attempt: 1,
  });

  let isLive = true;
  const timer = setInterval(() => {
    const at = host.now();
    const changed = host.db
      .query(
        `UPDATE effect_leases SET heartbeat_at = ?, expires_at = ?, updated_at = ?
         WHERE id = ? AND token = ? AND status = 'active' AND released_at IS NULL`,
      )
      .run(at, at + options.ttlMs, at, lease.id, lease.token).changes;
    if (changed !== 1) isLive = false;
  }, options.heartbeatMs);
  timer.unref?.();

  const isCurrent = (): boolean => {
    if (!isLive) return false;
    const fresh = checkedRow(
      isCurrentRowSchema,
      host.db.query("SELECT token, status, released_at FROM effect_leases WHERE id = ?").get(lease.id),
    );
    return fresh !== null && fresh.token === lease.token && fresh.status === "active" && fresh.released_at === null;
  };

  const sleep = host.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  try {
    for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
      if (!isCurrent()) {
        audit(host.db, host.now(), host.owner, "effect.cancelled", "effect", lease.id, undefined, {
          kind: options.kind,
          token: lease.token,
          reason: "cancelled before the attempt",
        });
        return { status: "cancelled" };
      }
      try {
        const effectOutcome = await run({ token: lease.token, attempt, isCurrent });
        const at = host.now();
        if (!finish(host, lease, "done", { outcome: effectOutcome }, at)) return { status: "cancelled" };
        audit(host.db, at, host.owner, "effect.finished", "effect", lease.id, undefined, {
          kind: options.kind,
          token: lease.token,
          attempt,
        });
        return { status: "done", outcome: effectOutcome, attempt, replayed: false };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        const failure = options.classify(error);
        if (!isCurrent()) {
          audit(host.db, host.now(), host.owner, "effect.cancelled", "effect", lease.id, undefined, {
            kind: options.kind,
            token: lease.token,
            reason: "cancelled during the attempt",
          });
          return { status: "cancelled" };
        }
        if (failure === "transient" && attempt < options.maxAttempts) {
          const delayMs = backoffMs(attempt);
          audit(host.db, host.now(), host.owner, "effect.retried", "effect", lease.id, undefined, {
            kind: options.kind,
            token: lease.token,
            attempt,
            nextRetryAt: host.now() + delayMs,
            reason,
          });
          await sleep(delayMs);
          continue;
        }
        const at = host.now();
        const outcome = { reason, kind: failure };
        finish(host, lease, "failed", outcome, at);
        audit(host.db, at, host.owner, "effect.failed", "effect", lease.id, undefined, {
          kind: options.kind,
          token: lease.token,
          attempt,
          failure,
          reason,
        });
        if (failure === "policy") return { status: "policy", reason };
        return { status: "failed", reason, attempt };
      }
    }
    return { status: "failed", reason: "attempts exhausted", attempt: options.maxAttempts };
  } finally {
    clearInterval(timer);
  }
}
