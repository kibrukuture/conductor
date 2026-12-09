import type { Database } from "bun:sqlite";
import { kindRole } from "#src/capabilities/models/index.ts";
import { readVerdictReasons } from "#src/capabilities/plans/application/verdict-read.ts";
import type { StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { recoverInterruptedAttempts } from "#src/capabilities/runs/index.ts";
import { evaluatePlan, refreshReadySteps } from "#src/engine/domain.ts";
import { getPlan, getStep } from "#src/engine/store.ts";
import type { SessionPool } from "#src/runtime/pool.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";

/** The state child-plan tracking reads. */
export interface DelegationHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly pool: SessionPool;
}

export function advanceDelegations(host: DelegationHost, now = host.now): number {
  const rows = rowsOf<{
    step_id: string;
    plan_id: string;
    attempt_count: number;
    max_attempts: number;
    child_status: string;
  }>(
    host.db
      .query(
        `SELECT s.id AS step_id, s.plan_id, s.attempt_count, s.max_attempts, p.status AS child_status
       FROM steps s JOIN plans p ON p.id = s.child_plan_id
       WHERE s.status = 'running'`,
      )
      .all(),
  );
  let advanced = 0;
  // Verifier children: done means the parent passes, a blocked verdict repairs it.
  const verifierRows = rowsOf<{
    step_id: string;
    plan_id: string;
    attempt_count: number;
    max_attempts: number;
    child_status: string;
  }>(
    host.db
      .query(
        `SELECT s.id AS step_id, s.plan_id, s.attempt_count, s.max_attempts, p.status AS child_status
       FROM steps s JOIN plans p ON p.id = s.verifier_plan_id WHERE s.status = 'running'`,
      )
      .all(),
  );
  for (const row of verifierRows) {
    if (row.child_status === "done") {
      const changed = host.db
        .query("UPDATE steps SET status = 'done', updated_at = ? WHERE id = ? AND status = 'running'")
        .run(now, row.step_id).changes;
      if (changed === 1) {
        refreshReadySteps(host.db, row.plan_id, now);
        evaluatePlan(host.db, row.plan_id, now);
      }
      advanced += changed;
    } else if (row.child_status === "blocked" || row.child_status === "cancelled") {
      const next = row.attempt_count < row.max_attempts ? "repairing" : "blocked";
      const reasons = readVerdictReasons(host, row.step_id);
      // Clear the verifier link so a repaired attempt gets a fresh review.
      const changed = host.db
        .query(
          "UPDATE steps SET status = ?, verifier_feedback = ?, verifier_plan_id = NULL, updated_at = ? WHERE id = ? AND status = 'running'",
        )
        .run(next, reasons, now, row.step_id).changes;
      if (changed === 1 && next === "blocked") evaluatePlan(host.db, row.plan_id, now);
      advanced += changed;
    }
  }
  for (const row of rows) {
    if (row.child_status === "done") {
      advanced += host.db
        .query("UPDATE steps SET status = 'verifying', updated_at = ? WHERE id = ? AND status = 'running'")
        .run(now, row.step_id).changes;
    } else if (row.child_status === "blocked" || row.child_status === "cancelled") {
      const next = row.attempt_count < row.max_attempts ? "repairing" : "blocked";
      const changed = host.db
        .query("UPDATE steps SET status = ?, updated_at = ? WHERE id = ? AND status = 'running'")
        .run(next, now, row.step_id).changes;
      if (changed === 1 && next === "blocked") evaluatePlan(host.db, row.plan_id, now);
      advanced += changed;
    } else {
      continue;
    }
    // The child is terminal: its session goes back to the pool.
    if (host.config.pool.maxIdle > 0) {
      const parentStep = getStep(host.db, row.step_id);
      const childPlan = parentStep?.child_plan_id ? getPlan(host.db, parentStep.child_plan_id) : null;
      const delegate = parseJson<{ kind?: "explore" | "review" | "implement" | "test" } | null>(
        parentStep?.delegate_json ?? "null",
        null,
      );
      if (childPlan) {
        host.pool.release({ id: childPlan.session_id, role: delegate?.kind ? kindRole(delegate.kind) : "execute" });
      }
    }
  }
  return advanced;
}

/** A step left running with no live run goes back to repair (or blocks). */
export function reconcileOrphanedSteps(host: DelegationHost): number {
  const now = host.now;
  // A historical interrupted turn may have been written as a failed run. It is
  // not a failed attempt; repair it before deciding anything about the step.
  const cancelledAttempts = recoverInterruptedAttempts(host.db, now);
  const steps = rowsOf<StepRow>(
    host.db
      .query(
        // A delegated step waits on its child plan and is legitimately runless.
        `SELECT s.* FROM steps s WHERE s.status = 'running' AND s.child_plan_id IS NULL AND s.verifier_plan_id IS NULL AND NOT EXISTS (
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
