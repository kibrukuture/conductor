import type { Database } from "bun:sqlite";
import type { StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { recoverInterruptedAttempts } from "#src/capabilities/runs/index.ts";
import { evaluatePlan } from "#src/engine/domain.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";

/** The state a runless-step repair reads. */
export interface OrphanedStepHost {
  readonly db: Database;
  readonly now: number;
}

/** A step left running with no live run goes back to repair (or blocks). */
export function reconcileOrphanedSteps(host: OrphanedStepHost): number {
  const now = host.now;
  // A historical interrupted turn may have been written as a failed run. It is
  // not a failed attempt; repair it before deciding anything about the step.
  const cancelledAttempts = recoverInterruptedAttempts(host.db, now);
  const steps = checkedRows(
    stepRowSchema,
    host.db
      .query(
        `SELECT s.* FROM steps s WHERE s.status = 'running' AND NOT EXISTS (
         SELECT 1 FROM runs r WHERE r.step_id = s.id AND r.status IN ('queued','running','uncertain'))`,
      )
      .all(),
  );
  let reconciled = 0;
  for (const step of steps) {
    const next = step.attempt_count < step.max_attempts ? "repairing" : "blocked";
    const changed = host.db
      .query("UPDATE steps SET status = ?, updated_at = ? WHERE id = ? AND status = 'running'")
      .run(next, now, step.id).changes;
    if (changed === 1) {
      reconciled++;
      if (next === "blocked") evaluatePlan(host.db, step.plan_id, now);
    }
  }
  return reconciled + cancelledAttempts.steps;
}
