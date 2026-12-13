import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import { audit, pausePlan, resumePlan } from "#src/engine/domain.ts";
import { getPlan, getStep } from "#src/engine/store.ts";
import { type ConnectionHealth, threadHealthId } from "#src/runtime/health.ts";
import { isRuntimeWide, type RuntimeFailureKind } from "#src/runtime/runtime-failure.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const runtimeFailureStreakRowSchema = z.object({ isRuntimeFailure: z.number() });

const resumeRuntimePausesRowSchema = z.object({ id: z.string(), runtime: z.string() });

const runtimePauseRowSchema = z.object({ at: z.number(), reason: z.string().nullable() });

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
  /** The runtime adapter name the run's session uses. */
  readonly runtime: string;
  readonly kind: RuntimeFailureKind;
  readonly error: string;
}

/**
 * Settles a run the runtime could not carry: its thread was unreachable or
 * gone, or its CLI failed. That says nothing about the step's work, so it must
 * never cost the step an attempt or block it.
 *
 * The attempt is handed back and the step returns to ready. The conversation
 * waits with a growing backoff, so a provider that is down is not hammered. The
 * runtime itself is marked unhealthy, which holds every plan on it, only when
 * the failure says the runtime is down; a lost conversation or a broken-off
 * turn holds its own plan alone. A lost conversation is replaced on the next
 * tick.
 *
 * After RUNTIME_FAILURE_LIMIT runtime failures in a row the plan is paused,
 * with the reason: still not a failed attempt. The pause waits on an outside
 * cause, so Conductor resumes it itself (resumeRuntimePauses) once the runtime
 * is healthy again; nobody has to.
 */
export function settleRuntimeFailure(host: RuntimeSettlementHost, failedRun: RuntimeFailedRun, now: number): void {
  // A late or repeated report for a run that already ended changes nothing.
  const live = host.runs.selectRun(failedRun.runId);
  if (!live || !["queued", "running", "uncertain"].includes(live.status)) return;
  host.runs.finishCancelled(failedRun.runId, now, { restoreAttempt: true });
  const reason = failedRun.error.slice(0, 200);
  const { failures, backoffMs } = host.health.recordFailure(threadHealthId(live.session_id), now, reason);
  if (isRuntimeWide(failedRun.kind)) host.health.recordFailure(failedRun.runtime, now, reason);
  if (failedRun.kind === "thread_missing") host.health.reportLostThread();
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
  const recent = checkedRows(
    runtimeFailureStreakRowSchema,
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

/** How long a runtime pause waits before Conductor tries the runtime again. */
export const RUNTIME_PAUSE_WAIT_MS = 5 * 60_000;
const RUNTIME_PAUSE_PREFIX = "runtime ";

export interface RuntimePause {
  readonly reason: string;
  readonly resumesAt: number;
}

/** Why Conductor paused a plan for its runtime and when it goes on, or null when the pause is someone's decision. */
export function readRuntimePause(db: Database, planId: string): RuntimePause | null {
  const pause = checkedRow(
    runtimePauseRowSchema,
    db
      .query(
        `SELECT at, json_extract(after_json, '$.reason') AS reason FROM audit_log
         WHERE action = 'plan.paused' AND entity_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(planId),
  );
  if (!pause?.reason?.startsWith(RUNTIME_PAUSE_PREFIX)) return null;
  return { reason: pause.reason, resumesAt: pause.at + RUNTIME_PAUSE_WAIT_MS };
}

/**
 * A plan Conductor paused for its runtime (repeated runtime failures, or a
 * lost runtime session) is waiting on an outside cause, not on a person. Once
 * the wait has passed and the runtime is not unhealthy, Conductor resumes it.
 * If the runtime still fails, the plan is paused again and waits again. A pause
 * the owner made, or any other reason, is left alone.
 */
export function resumeRuntimePauses(host: {
  readonly db: Database;
  readonly health: ConnectionHealth;
  now(): number;
}): number {
  const paused = checkedRows(
    resumeRuntimePausesRowSchema,
    host.db
      .query(
        `SELECT p.id, s.runtime FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE p.status = 'paused' AND s.detached_at IS NULL`,
      )
      .all(),
  );
  let resumeCount = 0;
  for (const plan of paused) {
    const pause = readRuntimePause(host.db, plan.id);
    if (!pause || host.now() < pause.resumesAt) continue;
    if (host.health.isUnhealthy(plan.runtime)) continue;
    resumePlan(host.db, plan.id, host.now());
    audit(host.db, host.now(), "system", "plan.auto_resumed", "plan", plan.id, undefined, {
      pausedFor: pause.reason,
      runtime: plan.runtime,
    });
    resumeCount++;
  }
  return resumeCount;
}
