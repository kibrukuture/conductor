import type { Database } from "bun:sqlite";
import type { ComposedPrompt } from "../../../agent/prompt";
import {
  appendAttempt,
  audit,
  blockStep,
  chargeBudget,
  checkBudget,
  enqueueOutbox,
  evaluatePlan,
  getWorkspace,
} from "../../../engine/domain";
import type { PlanRow, SessionRow, StepRow } from "../../../engine/rows";
import { getPlan, getSession } from "../../../engine/store";
import type { ConnectionHealth } from "../../../runtime/health";
import type { SessionPool } from "../../../runtime/pool";
import type { RuntimeAdapter } from "../../../runtime/runtime";
import type { ConductorConfig } from "../../../shared/config";
import { ConductorError, hashString, parseJson } from "../../../shared/core";
import type { Logger } from "../../../shared/logging";
import type { Metrics } from "../../../telemetry/metrics";
import type { Tracer } from "../../../telemetry/tracing";
import { buildCanary } from "../../compaction";
import { acquireLease, getActiveLease, releaseLease } from "../../leases";
import { nextEffort } from "../../models";
import type { RunRow } from "../domain/run";
import { type Delegation, expandDelegation } from "./dispatch-delegation";
import { resolveTarget } from "./dispatch-target";
import type { RunPort } from "./port";

/** Everything a single step dispatch reads from the engine. */
export interface RunStepHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
  readonly now: number;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly tracer?: Tracer;
  readonly pool: SessionPool;
  readonly health: ConnectionHealth;
  readonly runs: RunPort;
  writePlanDocument(plan: PlanRow, current: StepRow, rootPath: string): string;
  applyModelRouting(step: StepRow, session: SessionRow, now: number): Promise<string | null>;
  composeForStep(
    step: StepRow,
    plan: PlanRow,
    options?: { planDocumentPath?: string; contextPressure?: boolean },
  ): ComposedPrompt;
  ensureDayBudget(workspaceId: string, now: number): { id: string };
  requestApproval(input: {
    sessionId: string | null;
    kind: string;
    payload: unknown;
    channel: string;
    expiresAt: number;
    now: number;
  }): { id: string };
  autoReauthorize(sessionId: string): Promise<boolean>;
}

export async function dispatchStep(host: RunStepHost, step: StepRow): Promise<boolean> {
  const plan = getPlan(host.db, step.plan_id);
  if (plan?.status !== "active") return false;
  const session = getSession(host.db, plan.session_id);
  if (!session) return false;
  const resolvedTarget = resolveTarget(host, step, session);
  if ("error" in resolvedTarget) {
    blockStep(host.db, step.id, host.now, resolvedTarget.error);
    evaluatePlan(host.db, step.plan_id, host.now);
    return false;
  }
  const { adapter, target } = resolvedTarget;
  // A delegate step expands into a child plan instead of sending a prompt.
  const delegate = parseJson<Delegation | null>(step.delegate_json, null);
  if (delegate && !step.child_plan_id) {
    await expandDelegation(host, step, plan, session, adapter, delegate);
    return false;
  }

  // One run per session: never inject a second prompt while a turn is in flight.
  if (host.runs.activeRunForSession(target.id)) return false;
  // The runtime is the second source of truth: a turn started outside Conductor
  // still counts as busy, and a prompt must wait for it to finish.
  let busy = false;
  try {
    busy = (await adapter.getSession(target.runtime_session_id)).status === "busy";
  } catch {
    // Unreadable runtime: let the send attempt surface the real error.
  }
  // Never stack a step behind a running turn: the previous work must be
  // finished and verified first, or its bugs get built upon.
  if (busy) return false;
  // A runtime known to be unreachable is not worth a failed attempt.
  if (host.health.isUnhealthy(target.runtime)) return false;
  const now = host.now;
  let lease = getActiveLease(host.db, session.id);
  if (lease && lease.expires_at <= now) {
    releaseLease(host.db, lease.id, now);
    lease = null;
  }
  if (lease && lease.owner_id !== host.ownerId) return false;
  if (!lease) {
    lease = acquireLease(host.db, {
      sessionId: session.id,
      ownerId: host.ownerId,
      ttlMs: host.config.daemon.leaseTtlMs,
      now,
    });
  }
  if (!lease) return false;

  const workspace = getWorkspace(host.db, session.workspace_id);
  const budget = host.ensureDayBudget(session.workspace_id, now);
  // The concurrency cap is per workspace, not per plan: several plans share it.
  const running = host.runs.runningForWorkspace(target.workspace_id);
  const check = checkBudget(host.db, budget.id, { concurrent: running, attempts: 1 });
  if (!check.ok) {
    enqueueOutbox(host.db, {
      topic: "budget.exhausted",
      payload: { planId: plan.id, reason: check.reason },
      dedupeKey: `budget:${plan.id}:${now}`,
      now,
    });
    return false;
  }

  const workspaceForDoc = getWorkspace(host.db, session.workspace_id);
  const planDocumentPath = workspaceForDoc ? host.writePlanDocument(plan, step, workspaceForDoc.root_path) : undefined;
  await host.applyModelRouting(step, target, now);
  const contextPressure = target.force_handoff_at !== null;
  // A repair gets one level more reasoning effort when the runtime allows it.
  if (step.status === "repairing") {
    if (host.runtime.switchModel) {
      const from = step.model_variant;
      const to = nextEffort(from);
      if (to && to !== from && step.model) {
        await host.runtime.switchModel(target.runtime_session_id, { model: step.model, variant: to });
        host.db.query("UPDATE steps SET model_variant = ? WHERE id = ?").run(to, step.id);
        audit(host.db, now, "system", "session.effort_escalated", "step", step.id, undefined, { from, to });
      }
    } else if (!step.effort_noted_at) {
      audit(host.db, now, "system", "session.effort_unsupported", "step", step.id, undefined, {});
      host.db.query("UPDATE steps SET effort_noted_at = ? WHERE id = ?").run(now, step.id);
    }
  }

  const composed = host.composeForStep(step, plan, { planDocumentPath, contextPressure });
  const span = host.tracer?.startSpan("conductor.dispatch", {
    planId: plan.id,
    stepKey: step.key,
    runtime: adapter.id,
  });
  let run: RunRow;
  try {
    run = host.runs.beginAttempt({ stepId: step.id, sessionId: target.id, now });
  } catch {
    return false;
  }
  chargeBudget(host.db, budget.id, { attempts: 1 }, now);
  // The marker is outside the composed budget and identifies this run, so a
  // retried send can be recognized in the thread instead of duplicated.
  const canaryExpected = target.canary_pending_at
    ? parseJson<{
        goal: string;
        stepKey: string;
        acceptance: string;
        nextAction: string;
      } | null>(target.canary_expected_json, null)
    : null;
  const canary = canaryExpected ? `\n\n## Canary\n${buildCanary(canaryExpected)}` : "";
  const promptText = `${composed.text}${canary}\n\n<!-- conductor:run:${run.id} -->`;
  appendAttempt(host.db, { runId: run.id, number: run.attempt, promptHash: hashString(promptText), now });
  try {
    const handle = await adapter.sendPrompt(target.runtime_session_id, promptText, {
      idempotencyKey: run.id,
      metadata: { runId: run.id, planId: plan.id, stepId: step.id, title: `${step.key}: ${step.title}` },
    });
    host.runs.markRunning(run.id, now);
    if (handle.deduplicated) {
      audit(host.db, now, "system", "session.prompt_deduplicated", "run", run.id, undefined, {
        runtimeRunId: handle.runtimeRunId,
      });
    }
    host.db.query("UPDATE steps SET verifier_feedback = NULL WHERE id = ?").run(step.id);
    if (contextPressure) {
      host.db.query("UPDATE sessions SET force_handoff_at = NULL, updated_at = ? WHERE id = ?").run(now, target.id);
    }
    host.metrics?.increment("runs_started");
    host.metrics?.increment("steps_dispatched");
    host.db
      .query("UPDATE attempts SET result = ?, updated_at = ? WHERE run_id = ?")
      .run(handle.runtimeRunId, now, run.id);
    host.logger.info("step dispatched", { stepId: step.id, runId: run.id, workspace: workspace?.id });
    span?.end("ok", { runId: run.id });
    return true;
  } catch (error) {
    // A refused prompt is not automatically retryable: a 401 or a bad request
    // will fail the same way three times and waste the attempts.
    const retryable = error instanceof ConductorError ? error.retryable : true;
    host.runs.finishFailed(run.id, retryable, { error: String(error) }, now);
    if (error instanceof ConductorError && (error.details as { reauth?: boolean } | undefined)?.reauth) {
      audit(host.db, now, "system", "session.reauth_required", "session", target.id, undefined, {
        error: String(error).slice(0, 300),
      });
      host.requestApproval({
        sessionId: target.id,
        kind: "permission_reply",
        payload: { reauth: true, message: "T3 authorization expired: run `conductor t3 login --url <mcp url>`" },
        channel: host.config.approvals.channels[0] ?? "cli",
        expiresAt: now + 24 * 3_600_000,
        now,
      });
      if (host.config.auth.autoReauth) void host.autoReauthorize(target.id);
    }
    host.logger.error("dispatch failed", { stepId: step.id, error: String(error) });
    span?.end("error", { runId: run.id, error: String(error).slice(0, 200) });
    return false;
  }
}
