import type { Database } from "bun:sqlite";
import { resolveModel, SqliteModelHealth } from "#src/capabilities/models/index.ts";
import { audit, enqueueOutbox } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { getPlan } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

/** The state blocked-step escalation reads. */
export interface EscalationHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
}

/**
 * A blocked step is not necessarily a dead end. Escalate it once: extra
 * attempts, the stronger role model, and the plan reopened if it was blocked.
 * `escalated_at` guarantees it happens at most once per step.
 */
export function escalateBlockedSteps(host: EscalationHost): Promise<number> {
  const escalation = host.config.policy.escalation;
  if (!escalation.enabled) return Promise.resolve(0);
  const now = host.now;
  const steps = rowsOf<StepRow>(
    host.db
      .query(
        `SELECT s.* FROM steps s JOIN plans p ON p.id = s.plan_id
       WHERE s.status IN ('blocked','stale') AND s.escalated_at IS NULL AND s.attempt_count < 4
         AND p.status IN ('active','blocked')
       ORDER BY s.priority DESC, s.created_at`,
      )
      .all(),
  );
  const health = new SqliteModelHealth(host.db);
  let escalated = 0;
  for (const step of steps) {
    const plan = getPlan(host.db, step.plan_id);
    if (!plan) continue;
    const resolved = resolveModel({ roles: host.config.models.roles }, escalation.role, health, now);
    const changed = tx(host.db, () => {
      const updated = host.db
        .query(
          `UPDATE steps SET status = 'ready', max_attempts = MIN(4, max_attempts + ?), model = COALESCE(?, model),
             escalated_at = ?, updated_at = ?
           WHERE id = ? AND status IN ('blocked','stale') AND escalated_at IS NULL`,
        )
        .run(escalation.extraAttempts, resolved.model, now, now, step.id).changes;
      if (updated !== 1) return 0;
      audit(host.db, now, "system", "step.escalated", "step", step.id, undefined, {
        extraAttempts: escalation.extraAttempts,
        model: resolved.model,
        role: escalation.role,
      });
      enqueueOutbox(host.db, {
        topic: "step.escalated",
        payload: { stepId: step.id, planId: plan.id, model: resolved.model },
        dedupeKey: `escalation:${step.id}`,
        now,
      });
      if (plan.status === "blocked") {
        host.db
          .query("UPDATE plans SET status = 'active', updated_at = ? WHERE id = ? AND status = 'blocked'")
          .run(now, plan.id);
      }
      return updated;
    });
    escalated += changed;
  }
  return Promise.resolve(escalated);
}
