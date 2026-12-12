import type { Database } from "bun:sqlite";
import { z } from "zod";
import { expireApprovals } from "#src/capabilities/approvals/index.ts";
import { expireLeases } from "#src/capabilities/leases/index.ts";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import type { RunRow } from "#src/capabilities/runs/domain/run.ts";
import { runRowSchema } from "#src/capabilities/runs/domain/run.ts";
import { audit, evaluatePlan, recoverOutbox, refreshReadySteps, transition } from "#src/engine/domain.ts";
import type { SessionRow } from "#src/engine/rows.ts";
import { getPlan, getPlanSteps, getSession, listPlans } from "#src/engine/store.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import type { Logger } from "#src/shared/logging.ts";
import { checkedRows } from "#src/shared/schema.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";

export interface RecoveryReport {
  expiredLeases: number;
  uncertainRuns: number;
  cancelledRuns: number;
  interruptedRuns: number;
  recoveredOutbox: number;
  expiredApprovals: number;
}

/** The state a recovery pass reads and the transitions it may apply. */
export interface RunRecoveryHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly runs: RunPort;
  readonly health: ConnectionHealth;
  rematerializeLostSessions(): Promise<{ replaced: number; paused: number }>;
}

export async function recover(host: RunRecoveryHost): Promise<RecoveryReport> {
  const now = host.now;
  const expired = expireLeases(host.db, now);
  const running = host.runs.selectRuns("running");
  for (const run of running) {
    host.runs.finishUncertain(run.id, now);
    host.metrics?.increment("runs_uncertain");
  }
  const queued = host.runs.selectRuns("queued");
  for (const run of queued) {
    // Conductor stopped before the prompt was sent: the agent never tried.
    host.runs.finishCancelled(run.id, now, { restoreAttempt: true });
  }
  const rematerialized = await host.rematerializeLostSessions();
  const recoveredOutbox = recoverOutbox(host.db, now);
  host.db.query("UPDATE events SET status = 'pending', updated_at = ? WHERE status = 'processing'").run(now);
  const expiredApprovals = expireApprovals(host.db, now);
  for (const plan of listPlans(host.db)) {
    if (plan.status === "active") refreshReadySteps(host.db, plan.id, now);
  }
  const interruptsRecovered = recoverInterruptedAttempts(host.db, now);
  host.logger.info("recovery complete", {
    expiredLeases: expired.length,
    uncertainRuns: running.length,
    cancelledRuns: queued.length,
    interruptedRuns: interruptsRecovered.runs,
    rematerialized: rematerialized.replaced,
    paused: rematerialized.paused,
    recoveredOutbox,
  });
  return {
    expiredLeases: expired.length,
    uncertainRuns: running.length,
    cancelledRuns: queued.length,
    interruptedRuns: interruptsRecovered.runs,
    recoveredOutbox,
    expiredApprovals,
  };
}

export interface InterruptRecoveryReport {
  readonly runs: number;
  readonly steps: number;
  readonly plans: number;
}

const interruptedRunSchema = z.object({
  id: z.string(),
  step_id: z.string(),
  plan_id: z.string(),
  step_status: z.string(),
  step_attempts: z.number(),
  plan_status: z.string(),
});

type InterruptedRun = z.infer<typeof interruptedRunSchema>;

/**
 * An interrupted turn used to be written as a failed run, which charged an
 * attempt and could block the step and the plan. This repairs that history:
 * the run is cancelled, the attempt is handed back, the step returns to ready
 * and a plan blocked only by those interrupts is released. It is idempotent:
 * a recovered run is no longer failed, so a second pass finds nothing.
 */
export function recoverInterruptedAttempts(db: Database, now: number): InterruptRecoveryReport {
  return tx(db, () => {
    const runRows = checkedRows(
      interruptedRunSchema,
      db
        .query(
          `SELECT r.id AS id, r.step_id AS step_id, s.plan_id AS plan_id,
                  s.status AS step_status, s.attempt_count AS step_attempts, p.status AS plan_status
           FROM runs r
           JOIN steps s ON s.id = r.step_id
           JOIN plans p ON p.id = s.plan_id
           WHERE r.status = 'failed' AND r.summary = 'thread interrupted'
           ORDER BY r.created_at`,
        )
        .all(),
    );
    if (runRows.length === 0) return { runs: 0, steps: 0, plans: 0 };
    const runsByStep = new Map<string, string[]>();
    const runsByPlan = new Map<string, number>();
    const stepsByPlan = new Map<string, Set<string>>();
    const planIds = new Set<string>();
    for (const run of runRows) {
      if (!transition(db, "runs", run.id, ["failed"], "cancelled", { ended_at: now }, now)) continue;
      const list = runsByStep.get(run.step_id) ?? [];
      list.push(run.id);
      runsByStep.set(run.step_id, list);
      planIds.add(run.plan_id);
      runsByPlan.set(run.plan_id, (runsByPlan.get(run.plan_id) ?? 0) + 1);
      const stepSet = stepsByPlan.get(run.plan_id) ?? new Set<string>();
      stepSet.add(run.step_id);
      stepsByPlan.set(run.plan_id, stepSet);
    }
    let stepsRecovered = 0;
    for (const [stepId, runIds] of runsByStep) {
      const changed = db
        .query(
          `UPDATE steps
           SET attempt_count = max(0, attempt_count - ?),
               status = CASE WHEN status = 'blocked' THEN 'ready' ELSE status END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(runIds.length, now, stepId).changes;
      if (changed === 1) stepsRecovered++;
    }
    let plansRecovered = 0;
    for (const planId of planIds) {
      const plan = getPlan(db, planId);
      if (!plan) continue;
      const steps = getPlanSteps(db, planId);
      const isStillBlocked = steps.some(
        (step) => step.status === "blocked" && step.stale_reason !== "dependency_stale",
      );
      const hasDrift = steps.some((step) => step.status === "unverified" || step.status === "stale");
      if (plan.status === "blocked" && !isStillBlocked && !hasDrift) {
        transition(db, "plans", planId, ["blocked"], "active", {}, now);
      }
      refreshReadySteps(db, planId, now);
      evaluatePlan(db, planId, now);
      plansRecovered++;
      audit(db, now, "system", "plan.interrupts_recovered", "plan", planId, undefined, {
        runs: runsByPlan.get(planId) ?? 0,
        steps: stepsByPlan.get(planId)?.size ?? 0,
      });
    }
    return { runs: [...runsByStep.values()].flat().length, steps: stepsRecovered, plans: plansRecovered };
  });
}

/** Resolve an uncertain run only with runtime evidence: idle means it is over. */
function adapterFor(host: RunRecoveryHost, runtime: string): RuntimeAdapter {
  return host.runtimes[runtime] ?? host.runtime;
}

export async function reconcileUncertain(
  host: RunRecoveryHost,
  maxAgeMs = host.config.tuning.uncertainReconcileMs,
): Promise<number> {
  const now = host.now;
  const rows = checkedRows(
    runRowSchema,
    host.db.query("SELECT * FROM runs WHERE status = 'uncertain' AND updated_at <= ?").all(now - maxAgeMs),
  );
  let reconciled = 0;
  for (const run of rows) {
    const session = getSession(host.db, run.session_id);
    if (!session) continue;
    let status: string;
    try {
      status = (await adapterFor(host, session.runtime).getSession(session.runtime_session_id)).status;
    } catch {
      continue;
    }
    if (status !== "idle") continue;
    host.runs.finishCancelled(run.id, now);
    reconciled++;
  }
  return reconciled;
}

/**
 * A run marked running whose turn actually died would block the plan forever.
 * Only the runtime can say whether the turn is still alive, so ask it: busy
 * keeps the run, idle marks it uncertain (never succeeded), unknown leaves it.
 */
export async function reconcileStaleRuns(
  host: RunRecoveryHost,
  maxIdleMs = host.config.daemon.staleRunMs,
): Promise<number> {
  const now = host.now;
  const rows = checkedRows(
    runRowSchema,
    host.db
      .query(`SELECT r.* FROM runs r WHERE r.status = 'running' AND r.started_at IS NOT NULL AND r.started_at <= ?`)
      .all(now - maxIdleMs),
  );
  let reconciled = 0;
  for (const run of rows) {
    const session = getSession(host.db, run.session_id);
    if (!session) continue;
    let status: string;
    try {
      status = (await adapterFor(host, session.runtime).getSession(session.runtime_session_id)).status;
    } catch (error) {
      host.logger.warn("stale run check failed", { runId: run.id, error: String(error) });
      continue;
    }
    if (status !== "idle") continue;
    host.runs.finishUncertain(run.id, now);
    host.metrics?.increment("runs_uncertain");
    reconciled++;
  }
  return reconciled;
}

/**
 * The turn could not be stopped, so its conversation may stay busy for good and
 * hold every later step. It is left behind: the next tick gives the session a
 * new conversation. T3's command line, for one, has no way to stop a turn.
 */
function abandonThread(host: RunRecoveryHost, session: SessionRow, runId: string, error: unknown): void {
  audit(host.db, host.now, "system", "session.thread_abandoned", "session", session.id, undefined, {
    runtimeSessionId: session.runtime_session_id,
    runId,
    error: String(error).slice(0, 300),
  });
  host.health.reportLostThread();
}

/**
 * A hung runtime turn reports "busy" forever, so the stale check cannot help.
 * After maxRunMs the run is interrupted and failed, and the step repairs.
 */
export async function reapTimedOutRuns(host: RunRecoveryHost, maxRunMs = host.config.daemon.maxRunMs): Promise<number> {
  if (!maxRunMs) return 0;
  const now = host.now;
  const rows = checkedRows(
    runRowSchema,
    host.db
      .query("SELECT * FROM runs WHERE status = 'running' AND started_at IS NOT NULL AND started_at <= ?")
      .all(now - maxRunMs),
  );
  let reaped = 0;
  for (const run of rows) {
    const session = getSession(host.db, run.session_id);
    if (!session) continue;
    const adapter = host.runtimes[session.runtime] ?? host.runtime;
    try {
      await adapter.interrupt(session.runtime_session_id);
    } catch (error) {
      host.logger.warn("could not interrupt a timed out run", { runId: run.id, error: String(error) });
      abandonThread(host, session, run.id, error);
    }
    host.runs.finishFailed(run.id, true, { error: `run exceeded ${maxRunMs}ms and was interrupted` }, now);
    audit(host.db, now, "system", "run.timed_out", "run", run.id, undefined, { maxRunMs });
    host.metrics?.increment("runs_timed_out");
    reaped++;
  }
  return reaped;
}

/**
 * A hung turn keeps reporting "running", so status alone cannot tell it from
 * a long build. The runtime's last-activity time can: no activity for
 * stallMs means the turn is dead, so interrupt it and let the step repair.
 */
export async function reapStalledRuns(host: RunRecoveryHost, stallMs = host.config.daemon.stallMs): Promise<number> {
  if (!stallMs) return 0;
  const now = host.now;
  const rows = checkedRows(
    runRowSchema,
    host.db
      .query("SELECT * FROM runs WHERE status = 'running' AND started_at IS NOT NULL AND started_at <= ?")
      .all(now - stallMs),
  );
  let reaped = 0;
  for (const run of rows) {
    const session = getSession(host.db, run.session_id);
    if (!session) continue;
    const adapter = host.runtimes[session.runtime] ?? host.runtime;
    if (!adapter.activity) continue;
    let last: number | null;
    try {
      last = await adapter.activity(session.runtime_session_id);
    } catch {
      continue;
    }
    if (last === null || now - last < stallMs) continue;
    try {
      await adapter.interrupt(session.runtime_session_id);
    } catch (error) {
      host.logger.warn("could not interrupt a stalled run", { runId: run.id, error: String(error) });
      abandonThread(host, session, run.id, error);
    }
    host.runs.finishFailed(run.id, true, { error: `no activity for ${stallMs}ms; interrupted` }, now);
    audit(host.db, now, "system", "run.stalled", "run", run.id, undefined, { stallMs, lastActivityAt: last });
    host.metrics?.increment("runs_stalled");
    reaped++;
  }
  return reaped;
}
