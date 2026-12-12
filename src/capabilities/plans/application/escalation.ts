import type { Database } from "bun:sqlite";
import { z } from "zod";
import { resolveModel, SqliteModelHealth } from "#src/capabilities/models/index.ts";
import type { StepReviewState } from "#src/capabilities/plans/application/failure/step-review.ts";
import {
  REPAIR_LEVEL_ORDER,
  type RepairLevel,
  repairLevelAt,
} from "#src/capabilities/plans/application/repair-levels.ts";
import { type StepRow, stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { audit, enqueueOutbox } from "#src/engine/domain.ts";
import { getPlan } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema } from "#src/shared/schema.ts";

const currentStepLevelRowSchema = z.object({ level: z.string().nullable() });

/** The state blocked-step escalation reads. */
export interface EscalationHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
}

/** Fresh attempts a stuck step gets at each new level. */
const LEVEL_ATTEMPTS = 2;

/**
 * A step that used up its attempts is stuck, not failed: there is no such
 * thing as "the agent failed". Each time it gets stuck Conductor reopens it one
 * level higher in REPAIR_LEVEL_ORDER (research, the stronger model, a new
 * approach, then the order repeats), with fresh attempts and the level's
 * orders in its repair prompt. Nobody is asked.
 *
 * Before a new approach the step itself is judged, because a step can ask for
 * something impossible. A corrected step starts again with plain repairs.
 *
 * Only steps that ran out of attempts climb. A step the owner blocked by hand,
 * or one blocked for a truth reason (stale_reason), is left alone.
 */
export async function escalateBlockedSteps(
  host: EscalationHost,
  judgeStep: (step: StepRow) => Promise<StepReviewState> = () => Promise.resolve("finished"),
): Promise<number> {
  const escalation = host.config.policy.escalation;
  if (!escalation.enabled) return 0;
  const now = host.now;
  const steps = checkedRows(
    stepRowSchema,
    host.db
      .query(
        `SELECT s.* FROM steps s JOIN plans p ON p.id = s.plan_id
       WHERE s.status = 'blocked' AND s.stale_reason IS NULL AND s.attempt_count >= s.max_attempts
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
    const levelNumber = stepLevelCount(host.db, step.id) + 1;
    const nextLevel = repairLevelAt(levelNumber);
    const review = nextLevel === "new_approach" ? await judgeStep(step) : "finished";
    if (review === "waiting") continue;
    const level = review === "corrected" ? "repair" : nextLevel;
    const model =
      level === "stronger_model"
        ? resolveModel({ roles: host.config.models.roles }, escalation.role, health, now).model
        : null;
    const extraAttempts = Math.max(LEVEL_ATTEMPTS, escalation.extraAttempts);
    const changed = tx(host.db, () => {
      const updated = host.db
        .query(
          `UPDATE steps SET status = 'ready', max_attempts = attempt_count + ?, model = COALESCE(?, model),
             escalated_at = ?, updated_at = ?
           WHERE id = ? AND status = 'blocked' AND attempt_count >= max_attempts`,
        )
        .run(extraAttempts, model, now, now, step.id).changes;
      if (updated !== 1) return 0;
      audit(host.db, now, "system", "step.escalated", "step", step.id, undefined, {
        extraAttempts,
        level,
        levelNumber,
        model,
        role: escalation.role,
      });
      enqueueOutbox(host.db, {
        topic: "step.escalated",
        payload: { stepId: step.id, planId: plan.id, level, model },
        dedupeKey: `escalation:${step.id}:${levelNumber}`,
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
  return escalated;
}

/** How many times this step has climbed a level already. */
function stepLevelCount(db: Database, stepId: string): number {
  return (
    checkedRow(
      countRowSchema,
      db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'step.escalated' AND entity_id = ?").get(stepId),
    )?.n ?? 0
  );
}

/** The level a step is working at now; "repair" until it first gets stuck. */
export function currentStepLevel(db: Database, stepId: string): RepairLevel {
  const latest = checkedRow(
    currentStepLevelRowSchema,
    db
      .query(
        `SELECT json_extract(after_json, '$.level') AS level FROM audit_log
         WHERE action = 'step.escalated' AND entity_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(stepId),
  );
  return REPAIR_LEVEL_ORDER.find((level) => level === latest?.level) ?? "repair";
}
