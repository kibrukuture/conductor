import type { Database } from "bun:sqlite";
import type { ComposedPrompt } from "#src/agent/prompt.ts";
import { buildCanary, canaryFactsSchema } from "#src/capabilities/compaction/index.ts";
import { acquireLease, getActiveLease, releaseLease } from "#src/capabilities/leases/index.ts";
import { nextEffort } from "#src/capabilities/models/index.ts";
import {
  clearDispatchBlocked,
  type DispatchDecision,
  explainDispatch,
  recordDispatchBlocked,
} from "#src/capabilities/runs/application/dispatch-diagnostics.ts";
import { resolveTarget } from "#src/capabilities/runs/application/dispatch-target.ts";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import { settleRuntimeFailure } from "#src/capabilities/runs/application/runtime-settlement.ts";
import { describeStepWork } from "#src/capabilities/runs/application/work/step-work.ts";
import { createStepWorktree } from "#src/capabilities/runs/application/worktree.ts";
import type { RunRow } from "#src/capabilities/runs/domain/run.ts";
import { mainBranch } from "#src/capabilities/truth/index.ts";
import { appendAttempt, audit, chargeBudget, checkBudget, enqueueOutbox, getWorkspace } from "#src/engine/domain.ts";
import type { PlanRow, SessionRow, StepRow } from "#src/engine/rows.ts";
import { getPlan, getSession } from "#src/engine/store.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import { runtimeFailureKindOf } from "#src/runtime/runtime-failure.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { hashString, mustExist } from "#src/shared/core.ts";
import type { Logger } from "#src/shared/logging.ts";
import { jsonOrNull } from "#src/shared/schema.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";
import type { Tracer } from "#src/telemetry/tracing.ts";

function gitText(root: string, args: readonly string[]): string | null {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return run.exitCode === 0 ? run.stdout.toString().trim() : null;
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  const run = Bun.spawnSync(["git", "-C", root, "merge-base", "--is-ancestor", ancestor, descendant], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return run.exitCode === 0;
}

/** Everything a single step dispatch reads from the engine. */
export interface RunStepHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
  readonly now: number;
  readonly workspaceRoot: string;
  isKilled(): boolean;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly tracer?: Tracer;
  readonly health: ConnectionHealth;
  readonly runs: RunPort;
  applyModelRouting(step: StepRow, session: SessionRow, now: number): Promise<string | null>;
  composeForStep(step: StepRow, plan: PlanRow, options?: { hasContextPressure?: boolean | undefined }): ComposedPrompt;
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

/**
 * One message per plan, limit and day. A plan waits on a budget for hours and
 * dispatch looks every second, so a message per look would fill the outbox.
 */
function announceBudgetHold(db: Database, planId: string, gate: string, reason: string, now: number): void {
  enqueueOutbox(db, {
    topic: "budget.exhausted",
    payload: { planId, gate, reason },
    dedupeKey: `budget:${planId}:${gate}:${new Date(now).toISOString().slice(0, 10)}`,
    now,
  });
}

export async function dispatchStep(host: RunStepHost, step: StepRow): Promise<boolean> {
  const now = host.now;
  // Every refusal names a gate. The same decision is what `conductor why`
  // prints and what status shows, so there is no second explanation path.
  const decision = await explainDispatch(host, step);
  if (!decision.ok) {
    if (decision.gate === "budget_exhausted" || decision.gate === "concurrency_limit") {
      announceBudgetHold(host.db, step.plan_id, decision.gate, decision.detail, now);
    }
    // Every refused gate waits on a cause outside the work (the budget, the
    // runtime, Conductor's setup): the step stays ready with the reason shown,
    // and dispatch tries again each tick, so it resumes once the cause is gone.
    recordDispatchBlocked(host.db, step.plan_id, decision, now);
    return false;
  }

  const plan = mustExist(getPlan(host.db, step.plan_id), "row");
  const session = mustExist(getSession(host.db, plan.session_id), "row");
  const resolvedTarget = resolveTarget(host, step, session);
  if ("error" in resolvedTarget) {
    recordDispatchBlocked(
      host.db,
      step.plan_id,
      { ok: false, gate: "runtime_unknown", detail: resolvedTarget.error },
      now,
    );
    return false;
  }
  const { adapter, target } = resolvedTarget;
  // The attempt's base is a fact of dispatch, not a value inferred later. A
  // plan branch records its fork point; a plan with no branch falls back to its
  // recorded base; only a brand-new plan with neither reads the workspace HEAD.
  const baseRef = mainBranch(host.workspaceRoot);
  const branchHead = plan.branch
    ? gitText(host.workspaceRoot, ["rev-parse", "--verify", plan.branch])
    : gitText(host.workspaceRoot, ["rev-parse", "--verify", "HEAD"]);
  let dispatchBase: string | null = null;
  let baseKind: "branch_merge_base" | "plan_base" | "workspace_head" = "workspace_head";
  if (plan.branch) {
    const mergeBase =
      gitText(host.workspaceRoot, ["merge-base", `origin/${baseRef}`, plan.branch]) ??
      gitText(host.workspaceRoot, ["merge-base", baseRef, plan.branch]);
    if (mergeBase) {
      dispatchBase = mergeBase;
      baseKind = "branch_merge_base";
    }
  }
  if (!dispatchBase && plan.base_commit) {
    dispatchBase = plan.base_commit;
    baseKind = "plan_base";
  }
  if (!dispatchBase) {
    dispatchBase = gitText(host.workspaceRoot, ["rev-parse", "--verify", "HEAD"]);
    baseKind = "workspace_head";
  }
  if (dispatchBase && branchHead && !isAncestor(host.workspaceRoot, dispatchBase, branchHead)) {
    const detail = `stale_plan_base: plan ${plan.id} branch ${branchHead.slice(0, 12)} does not contain base ${dispatchBase.slice(0, 12)}`;
    recordDispatchBlocked(host.db, plan.id, { ok: false, gate: "stale_plan_base", detail }, now);
    return false;
  }

  // A workspace outside git has no commits and no branches to isolate; the
  // binding path already treats it as an explicit no-code-change run. Every
  // real repository gets its own worktree.
  const isRepository = gitText(host.workspaceRoot, ["rev-parse", "--is-inside-work-tree"]) === "true";
  const hasWorktree = host.config.policy.isolateWorktrees && isRepository;
  if (hasWorktree) {
    if (!adapter.capabilities().worktrees) {
      const detail = `runtime ${adapter.id} cannot isolate a worktree`;
      recordDispatchBlocked(host.db, step.plan_id, { ok: false, gate: "worktree_unsupported", detail }, now);
      return false;
    }
    if (!dispatchBase) {
      const detail = `workspace ${host.workspaceRoot} has no git HEAD for a worktree`;
      recordDispatchBlocked(host.db, step.plan_id, { ok: false, gate: "worktree_failed", detail }, now);
      return false;
    }
  }

  let lease = getActiveLease(host.db, target.id);
  if (lease && lease.expires_at <= now) {
    releaseLease(host.db, lease.id, now);
    lease = null;
  }
  if (lease && lease.owner_id !== host.ownerId) {
    recordDispatchBlocked(
      host.db,
      step.plan_id,
      { ok: false, gate: "lease_held", detail: `lease held by ${lease.owner_id} until ${lease.expires_at}` },
      now,
    );
    return false;
  }
  if (!lease) {
    lease = acquireLease(host.db, {
      sessionId: target.id,
      ownerId: host.ownerId,
      ttlMs: host.config.daemon.leaseTtlMs,
      now,
    });
  }
  if (!lease) {
    recordDispatchBlocked(
      host.db,
      step.plan_id,
      { ok: false, gate: "lease_held", detail: "could not acquire the lease" },
      now,
    );
    return false;
  }

  const workspace = getWorkspace(host.db, session.workspace_id);
  const budget = host.ensureDayBudget(session.workspace_id, now);
  // The concurrency cap is per workspace, not per plan: several plans share it.
  // Re-checked after the lease because another dispatch may have charged first.
  const running = host.runs.runningForWorkspace(target.workspace_id);
  const check = checkBudget(host.db, budget.id, { concurrent: running, attempts: 1 });
  if (!check.ok) {
    const gate = (check.reason ?? "").includes("concurrency") ? "concurrency_limit" : "budget_exhausted";
    const decision: DispatchDecision = { ok: false, gate, detail: check.reason ?? "budget exhausted" };
    announceBudgetHold(host.db, plan.id, gate, decision.detail, now);
    recordDispatchBlocked(host.db, plan.id, decision, now);
    return false;
  }

  await host.applyModelRouting(step, target, now);
  const hasContextPressure = target.force_handoff_at !== null;
  // A repair gets one level more reasoning effort when the runtime allows it.
  if (step.status === "repairing") {
    if (adapter.switchModel) {
      const from = step.model_variant;
      const to = nextEffort(from);
      if (to && to !== from && step.model) {
        await adapter.switchModel(target.runtime_session_id, { model: step.model, variant: to });
        host.db.query("UPDATE steps SET model_variant = ? WHERE id = ?").run(to, step.id);
        audit(host.db, now, "system", "session.effort_escalated", "step", step.id, undefined, { from, to });
      }
    } else if (!step.effort_noted_at) {
      audit(host.db, now, "system", "session.effort_unsupported", "step", step.id, undefined, {});
      host.db.query("UPDATE steps SET effort_noted_at = ? WHERE id = ?").run(now, step.id);
    }
  }

  const composed = host.composeForStep(step, plan, { hasContextPressure });
  const span = host.tracer?.startSpan("conductor.dispatch", {
    planId: plan.id,
    stepKey: step.key,
    runtime: adapter.id,
  });
  let run: RunRow;
  try {
    run = host.runs.beginAttempt({
      stepId: step.id,
      sessionId: target.id,
      now,
      baseCommit: dispatchBase,
      baseKind,
    });
  } catch {
    return false;
  }
  let workspaceText = "";
  let worktreePath: string | null = null;
  if (hasWorktree) {
    try {
      const worktree = createStepWorktree(host.db, {
        root: host.workspaceRoot,
        planId: plan.id,
        runId: run.id,
        stepId: step.id,
        now,
        ...(plan.branch ? { baseRef: plan.branch } : {}),
      });
      worktreePath = worktree.path;
      workspaceText = `\n\n## Workspace\nWork in ${worktree.path} on branch ${worktree.branch}. Do not commit: Conductor commits what you leave in this folder.${describeStepWork(worktree.work, step.id)}`;
    } catch (error) {
      const detail = `could not create a run worktree: ${String(error)}`;
      // The run never started: close it and hand its attempt back, so the
      // host problem costs the step nothing. The step waits with the reason
      // shown and is tried again on the next tick.
      host.runs.finishCancelled(run.id, now, { restoreAttempt: true });
      recordDispatchBlocked(host.db, step.plan_id, { ok: false, gate: "worktree_failed", detail }, now);
      return false;
    }
  }
  // The marker is outside the composed budget and identifies this run, so a
  // retried send can be recognized in the thread instead of duplicated.
  const canaryExpected = target.canary_pending_at ? jsonOrNull(canaryFactsSchema, target.canary_expected_json) : null;
  const canary = canaryExpected ? `\n\n## Canary\n${buildCanary(canaryExpected)}` : "";
  const promptText = `${composed.text}${canary}${workspaceText}\n\n<!-- conductor:run:${run.id} -->`;
  appendAttempt(host.db, { runId: run.id, number: run.attempt, promptHash: hashString(promptText), now });
  try {
    const runReply = await adapter.sendPrompt(target.runtime_session_id, promptText, {
      idempotencyKey: run.id,
      ...(worktreePath ? { worktree: worktreePath } : {}),
      metadata: { runId: run.id, planId: plan.id, stepId: step.id, title: `${step.key}: ${step.title}` },
    });
    host.runs.markRunning(run.id, now);
    host.health.recordSuccess(target.runtime, now);
    // The attempt is charged only after the runtime accepted the prompt. A
    // refused send (401, dead endpoint, bad request) leaves the day budget
    // intact; the failed run is still recorded above by beginAttempt.
    chargeBudget(host.db, budget.id, { attempts: 1 }, now);
    if (runReply.deduplicated) {
      audit(host.db, now, "system", "session.prompt_deduplicated", "run", run.id, undefined, {
        runtimeRunId: runReply.runtimeRunId,
      });
    }
    if (hasContextPressure) {
      host.db.query("UPDATE sessions SET force_handoff_at = NULL, updated_at = ? WHERE id = ?").run(now, target.id);
    }
    host.metrics?.increment("runs_started");
    host.metrics?.increment("steps_dispatched");
    host.db
      .query("UPDATE attempts SET result = ?, updated_at = ? WHERE run_id = ?")
      .run(runReply.runtimeRunId, now, run.id);
    host.logger.info("step dispatched", { stepId: step.id, runId: run.id, workspace: workspace?.id });
    clearDispatchBlocked(host.db, plan.id, now);
    span?.end("ok", { runId: run.id });
    return true;
  } catch (error) {
    // The runtime itself failed (its CLI, an unreachable or vanished thread, an
    // expired login) or refused the prompt: the work was never attempted, so
    // the attempt is handed back and the runtime is backed off instead of the
    // step being charged or blocked.
    const runtimeFailure = runtimeFailureKindOf(error);
    if (runtimeFailure) {
      settleRuntimeFailure(
        host,
        { runId: run.id, runtime: target.runtime, kind: runtimeFailure, error: String(error) },
        now,
      );
      if (runtimeFailure === "login_expired") requestLogin(host, target.id, String(error), now);
      host.logger.warn("dispatch hit a runtime failure", {
        stepId: step.id,
        kind: runtimeFailure,
        error: String(error),
      });
      span?.end("error", { runId: run.id, error: String(error).slice(0, 200) });
      return false;
    }
    host.runs.finishFailed(run.id, true, { error: String(error) }, now);
    host.logger.error("dispatch failed", { stepId: step.id, error: String(error) });
    span?.end("error", { runId: run.id, error: String(error).slice(0, 200) });
    return false;
  }
}

/**
 * Tells the owner a login expired, once while the notice is open, and starts
 * the automatic login. Nothing waits on the answer: the runtime is backed off
 * and tried again, so the plan goes on however the login gets renewed.
 */
function requestLogin(host: RunStepHost, sessionId: string, error: string, now: number): void {
  audit(host.db, now, "system", "session.reauth_required", "session", sessionId, undefined, {
    error: error.slice(0, 300),
  });
  const pendingRequest = host.db
    .query(
      `SELECT 1 FROM approvals WHERE session_id = ? AND status = 'pending' AND kind = 'permission_reply'
         AND json_extract(payload_json, '$.reauth') = 1`,
    )
    .get(sessionId);
  if (!pendingRequest) {
    host.requestApproval({
      sessionId,
      kind: "permission_reply",
      payload: { reauth: true, message: "T3 authorization expired: run `conductor t3 login --url <mcp url>`" },
      channel: host.config.approvals.channels[0] ?? "cli",
      expiresAt: now + 24 * 3_600_000,
      now,
    });
  }
  if (host.config.auth.autoReauth) void host.autoReauthorize(sessionId);
}
