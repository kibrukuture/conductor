import type { Database } from "bun:sqlite";
import { z } from "zod";
import { requestFromPayload } from "#src/agent/policy.ts";
import type { createApproval } from "#src/capabilities/approvals/index.ts";
import { checkCanaryOutcome } from "#src/capabilities/compaction/index.ts";
import type { EventRow } from "#src/capabilities/events/domain/event.ts";
import * as planLifecycle from "#src/capabilities/plans/index.ts";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import { resolveRun } from "#src/capabilities/runs/application/resolve-run.ts";
import {
  finishRunFailed,
  finishRunSucceeded,
  settleRuntimeFailure,
  settleRunUsage,
} from "#src/capabilities/runs/index.ts";
import type { ApprovalRow } from "#src/engine/domain.ts";
import { cancelPlan, getPlanningRequest, upsertTask } from "#src/engine/domain.ts";
import type { PlanningRequestRow } from "#src/engine/rows.ts";
import { getSession } from "#src/engine/store.ts";
import { type ConnectionHealth, threadHealthId } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import { runtimeFailureKindIn } from "#src/runtime/runtime-failure.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { asRecord, parseRecord } from "#src/shared/core.ts";
import type { Logger } from "#src/shared/logging.ts";
import { jsonOr } from "#src/shared/schema.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";

const leaseLostSchema = z.object({ sessionId: z.string().nullish(), runId: z.string().nullish() });

const killSwitchSchema = z.object({ planId: z.string().nullish() });

type Handler = (event: EventRow, now: number) => void;

/** The engine surface the runtime event handlers drive. */
export interface HandlerHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly runs: RunPort;
  readonly health: ConnectionHealth;
  requestApproval(input: Parameters<typeof createApproval>[1]): ApprovalRow;
  attachSession(sessionId: string, actor: string): void;
  ensureDayBudget(workspaceId: string, now: number): { id: string };
}

/**
 * The planning request a turn event belongs to. A planning turn has no run
 * row: its idempotency key is the request id, which a runtime that picked the
 * turn up again after a restart reports as `tracked:<id>`.
 */
function planningRequestOf(db: Database, payload: Record<string, unknown>): PlanningRequestRow | null {
  const key = payload["idempotencyKey"];
  return typeof key === "string" ? getPlanningRequest(db, key.replace(/^tracked:/, "")) : null;
}

/** A planning turn that failed or was stopped; true when the event was one. */
function endPlanningTurn(host: HandlerHost, payload: Record<string, unknown>, now: number): boolean {
  const planning = planningRequestOf(host.db, payload);
  if (!planning) return false;
  const reason = payload["error"] ?? payload["reason"];
  if (planning.status === "pending") {
    planLifecycle.failPlanningRequest(
      host,
      planning,
      typeof reason === "string" ? reason : "the planning turn failed",
      now,
    );
  }
  return true;
}

/** The runtime and integration event handlers, keyed by event type. */
export function buildHandlers(host: HandlerHost): Record<string, Handler> {
  return {
    turn_completed: (event, now) => {
      const payload = parseRecord(event.payload_json);
      const planning = planningRequestOf(host.db, payload);
      if (planning) {
        if (planning.status !== "pending") return;
        if (planning.step_id) planLifecycle.settleStepReview(host, planning, payload, now);
        else planLifecycle.settlePlanningRequest(host, planning, payload, now);
        return;
      }
      const run = resolveRun(host.runs, payload);
      if (!run) return;
      finishRunSucceeded(host.db, run.id, payload, now);
      host.health.recordSuccess(threadHealthId(run.session_id), now);
      settleRunUsage(host, run.id, now);
      checkCanaryOutcome(host, run, payload, now);
      host.metrics?.increment("runs_succeeded");
    },
    run_failed: (event, now) => {
      const payload = parseRecord(event.payload_json);
      if (endPlanningTurn(host, payload, now)) return;
      const run = resolveRun(host.runs, payload);
      if (!run) return;
      // The runtime lost the run (an unreadable or vanished thread): not a
      // failure of the work, so the attempt is handed back.
      const runtimeFailure = runtimeFailureKindIn(payload);
      const session = runtimeFailure ? getSession(host.db, run.session_id) : null;
      if (runtimeFailure && session) {
        const error = typeof payload["error"] === "string" ? payload["error"] : "runtime failure";
        settleRuntimeFailure(host, { runId: run.id, runtime: session.runtime, kind: runtimeFailure, error }, now);
        settleRunUsage(host, run.id, now);
        host.metrics?.increment("runs_runtime_failed");
        return;
      }
      const isRetryable = payload["isRetryable"] !== false;
      finishRunFailed(host.db, run.id, isRetryable, payload, now);
      settleRunUsage(host, run.id, now);
      host.metrics?.increment("runs_failed");
    },
    // A user steer or an operator stop ends the turn without judging the work.
    // The step returns to ready and its attempt is handed back, so three
    // interrupts can never block it at max attempts.
    run_interrupted: (event, now) => {
      const payload = parseRecord(event.payload_json);
      if (endPlanningTurn(host, payload, now)) return;
      const run = resolveRun(host.runs, payload);
      if (!run) return;
      host.runs.finishCancelled(run.id, now, { restoreAttempt: true });
      settleRunUsage(host, run.id, now);
      host.metrics?.increment("runs_interrupted");
    },
    permission_requested: (event, now) => {
      const payload = parseRecord(event.payload_json);
      const sessionId = typeof payload["sessionId"] === "string" ? payload["sessionId"] : null;
      if (!sessionId) return;
      host.requestApproval({
        sessionId,
        kind: "permission_reply",
        payload: {
          requestId: payload["requestId"] ?? payload["id"] ?? null,
          runtimeSessionId: payload["runtimeSessionId"] ?? null,
          request: requestFromPayload(payload),
        },
        channel: host.config.approvals.channels[0] ?? "cli",
        expiresAt: now + host.config.approvals.permissionExpiryMinutes * 60_000,
        now,
      });
    },
    question_asked: (event, now) => {
      const payload = parseRecord(event.payload_json);
      const sessionId = typeof payload["sessionId"] === "string" ? payload["sessionId"] : null;
      if (!sessionId) return;
      host.requestApproval({
        sessionId,
        kind: "step_approval",
        payload: { question: payload["question"] ?? payload["form"] ?? null },
        channel: host.config.approvals.channels[0] ?? "cli",
        expiresAt: now + host.config.approvals.planExpiryMinutes * 60_000,
        now,
      });
    },
    integration_task_created: (event, now) => {
      const payload = parseRecord(event.payload_json);
      const task = asRecord(payload["task"]);
      if (!task) return;
      upsertTask(host.db, {
        source: String(task["source"]),
        sourceId: String(task["sourceId"]),
        title: String(task["title"]),
        body: typeof task["body"] === "string" ? task["body"] : null,
        url: typeof task["url"] === "string" ? task["url"] : null,
        priority: Number(task["priority"] ?? 0),
        dedupeKey: String(task["dedupeKey"]),
        now,
      });
    },
    lease_lost: (event, now) => {
      const payload = jsonOr(leaseLostSchema, event.payload_json, {});
      if (payload.runId) {
        host.db
          .query(
            "UPDATE runs SET status = 'uncertain', ended_at = NULL, updated_at = ? WHERE id = ? AND status = 'running'",
          )
          .run(now, payload.runId);
        return;
      }
      if (payload.sessionId) {
        host.db
          .query(
            "UPDATE runs SET status = 'uncertain', ended_at = NULL, updated_at = ? WHERE session_id = ? AND status = 'running'",
          )
          .run(now, payload.sessionId);
        return;
      }
      // No identifier: only runs whose session has no live lease are uncertain.
      host.db
        .query(
          `UPDATE runs SET status = 'uncertain', ended_at = NULL, updated_at = ?
           WHERE status = 'running'
             AND session_id NOT IN (SELECT session_id FROM leases WHERE released_at IS NULL AND expires_at > ?)`,
        )
        .run(now, now);
    },
    kill_switch: (event, now) => {
      const payload = jsonOr(killSwitchSchema, event.payload_json, {});
      if (payload.planId) cancelPlan(host.db, payload.planId, now, "kill switch");
    },
    session_started: () => {},
    session_idle: () => {},
    approval_decided: () => {},
    "runtime.unknown": () => {},
  };
}
