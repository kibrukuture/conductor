import type { Database } from "bun:sqlite";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import { audit, pausePlan } from "#src/engine/domain.ts";
import { getPlan, getStep } from "#src/engine/store.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeFailureKind } from "#src/runtime/runtime-failure.ts";
import { rows as rowsOf } from "#src/shared/core.ts";

/**
 * Runtime failures in a row, for one step, before its plan is paused. A
 * runtime the health probe can reach but that keeps failing this step's
 * thread would otherwise retry at the probe cadence forever.
 */
export const RUNTIME_FAILURE_LIMIT = 5;

export interface RuntimeSettlementHost {
  readonly db: Database;
  readonly runs: RunPort;
  readonly health: ConnectionHealth;
}

export interface RuntimeFailedRun {
  readonly runId: string;
  /** The runtime adapter name the run's session uses, e.g. `t3code`. */
  readonly runtime: string;
  readonly kind: RuntimeFailureKind;
  readonly error: string;
}

/**
 * Settles a run the runtime could not carry: its thread was unreachable or
 * gone, or its CLI failed. That says nothing about the step's work, so it must
 * never cost the step an attempt or block it.
 *
 * The attempt is handed back and the step returns to ready. The runtime is
 * marked unhealthy, so the `runtime_unhealthy` dispatch gate holds the step
 * with exponential backoff until the health probe reaches the runtime again.
 * That pause also gives session rematerialization its turn to replace a thread
 * that no longer exists, instead of the step burning every attempt within
 * seconds of the thread going away.
 *
 * After RUNTIME_FAILURE_LIMIT runtime failures in a row the plan is paused,
 * with the reason, for the operator: still not a failed attempt, and resuming
 * the plan continues where it stopped.
 */
export function settleRuntimeFailure(host: RuntimeSettlementHost, failedRun: RuntimeFailedRun, now: number): void {
  // A late or repeated report for a run that already ended changes nothing.
  const live = host.runs.selectRun(failedRun.runId);
  if (!live || !["queued", "running", "uncertain"].includes(live.status)) return;
  host.runs.finishCancelled(failedRun.runId, now, { restoreAttempt: true });
  const { failures, backoffMs } = host.health.recordFailure(failedRun.runtime, now);
  audit(host.db, now, "system", "run.runtime_failed", "run", failedRun.runId, undefined, {
    runtime: failedRun.runtime,
    kind: failedRun.kind,
    error: failedRun.error.slice(0, 300),
    failures,
    backoffMs,
  });
  const step = getStep(host.db, live.step_id);
  if (!step) return;
  const failureCount = runtimeFailureStreak(host.db, step.id);
  if (failureCount < RUNTIME_FAILURE_LIMIT || getPlan(host.db, step.plan_id)?.status !== "active") return;
  pausePlan(
    host.db,
    step.plan_id,
    now,
    `runtime ${failedRun.runtime} failed step ${step.key} ${failureCount} times in a row (${failedRun.kind}): ${failedRun.error.slice(0, 200)}`,
  );
}

/** How many of the step's latest runs in a row the runtime failed. */
function runtimeFailureStreak(db: Database, stepId: string): number {
  const recent = rowsOf<{ isRuntimeFailure: number }>(
    db
      .query(
        `SELECT EXISTS (
           SELECT 1 FROM audit_log a
           WHERE a.entity_type = 'run' AND a.entity_id = r.id AND a.action = 'run.runtime_failed'
         ) AS isRuntimeFailure
         FROM runs r WHERE r.step_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
      )
      .all(stepId, RUNTIME_FAILURE_LIMIT + 1),
  );
  let count = 0;
  for (const entry of recent) {
    if (entry.isRuntimeFailure !== 1) break;
    count += 1;
  }
  return count;
}
