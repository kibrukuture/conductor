import type { Database } from "bun:sqlite";
import type { ComposedPrompt } from "#src/agent/prompt.ts";
import { buildCanary } from "#src/capabilities/compaction/index.ts";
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
import { createRunWorktree } from "#src/capabilities/runs/application/worktree.ts";
import type { RunRow } from "#src/capabilities/runs/domain/run.ts";
import {
  appendAttempt,
  audit,
  blockStep,
  chargeBudget,
  checkBudget,
  enqueueOutbox,
  evaluatePlan,
  getWorkspace,
} from "#src/engine/domain.ts";
import type { PlanRow, SessionRow, StepRow } from "#src/engine/rows.ts";
import { getPlan, getSession } from "#src/engine/store.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import { runtimeFailureKindOf } from "#src/runtime/runtime-failure.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, hashString, mustExist, parseJson } from "#src/shared/core.ts";
import type { Logger } from "#src/shared/logging.ts";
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
  writePlanDocument(plan: PlanRow, current: StepRow, rootPath: string): string;
  applyModelRouting(step: StepRow, session: SessionRow, now: number): Promise<string | null>;
  composeForStep(
    step: StepRow,
    plan: PlanRow,
    options?: { planDocumentPath?: string | undefined; hasContextPressure?: boolean | undefined },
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
  const now = host.now;
  // Every refusal names a gate. The same decision is what `conductor why`
  // prints and what status shows, so there is no second explanation path.
  const decision = await explainDispatch(host, step);
  if (!decision.ok) {
    if (decision.gate === "budget_exhausted" || decision.gate === "concurrency_limit") {
      enqueueOutbox(host.db, {
        topic: "budget.exhausted",
        payload: { planId: step.plan_id, gate: decision.gate, reason: decision.detail },
        dedupeKey: `budget:${step.plan_id}:${now}`,
        now,
      });
    }
    recordDispatchBlocked(host.db, step.plan_id, decision, now);
    // An unknown runtime cannot heal by waiting; the existing contract blocks
    // the step so the plan shows what to fix.
    if (decision.gate === "runtime_unknown") {
      blockStep(host.db, step.id, now, decision.detail);
      evaluatePlan(host.db, step.plan_id, now);
    }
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
    blockStep(host.db, step.id, now, resolvedTarget.error);
    evaluatePlan(host.db, step.plan_id, now);
    return false;
  }
  const { adapter, target } = resolvedTarget;
  // The attempt's base is a fact of dispatch, not a value inferred later. A
  // plan branch records its fork point; a plan with no branch falls back to its
  // recorded base; only a brand-new plan with neither reads the workspace HEAD.
  const baseRef = "master";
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
      blockStep(host.db, step.id, now, detail);
      evaluatePlan(host.db, step.plan_id, now);
      return false;
    }
    if (!dispatchBase) {
      const detail = `workspace ${host.workspaceRoot} has no git HEAD for a worktree`;
      recordDispatchBlocked(host.db, step.plan_id, { ok: false, gate: "worktree_failed", detail }, now);
      blockStep(host.db, step.id, now, detail);
      evaluatePlan(host.db, step.plan_id, now);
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
    enqueueOutbox(host.db, {
      topic: "budget.exhausted",
      payload: { planId: plan.id, gate, reason: decision.detail },
      dedupeKey: `budget:${plan.id}:${now}`,
      now,
    });
    recordDispatchBlocked(host.db, plan.id, decision, now);
    return false;
  }

  const workspaceForDoc = getWorkspace(host.db, session.workspace_id);
  const planDocumentPath = workspaceForDoc ? host.writePlanDocument(plan, step, workspaceForDoc.root_path) : undefined;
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

  const composed = host.composeForStep(step, plan, { planDocumentPath, hasContextPressure });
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
  if (hasWorktree) {
    try {
      const worktree = createRunWorktree(host.db, {
        root: host.workspaceRoot,
        planId: plan.id,
        runId: run.id,
        now,
        ...(plan.branch ? { baseRef: plan.branch } : {}),
      });
      workspaceText = `\n\n## Workspace\nWork in ${worktree.path} on branch ${worktree.branch}.`;
    } catch (error) {
      const detail = `could not create a run worktree: ${String(error)}`;
      // The run never started: close it and hand its attempt back, so the
      // block names the host problem without charging the step for it.
      host.runs.finishCancelled(run.id, now, { restoreAttempt: true });
      blockStep(host.db, step.id, now, detail);
      host.db
        .query("UPDATE steps SET dispatch_blocked_json = ? WHERE id = ?")
        .run(JSON.stringify({ gate: "worktree_failed", detail, at: now }), step.id);
      evaluatePlan(host.db, step.plan_id, now);
      return false;
    }
  }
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
  const promptText = `${composed.text}${canary}${workspaceText}\n\n<!-- conductor:run:${run.id} -->`;
  appendAttempt(host.db, { runId: run.id, number: run.attempt, promptHash: hashString(promptText), now });
  try {
    const runReply = await adapter.sendPrompt(target.runtime_session_id, promptText, {
      idempotencyKey: run.id,
      metadata: { runId: run.id, planId: plan.id, stepId: step.id, title: `${step.key}: ${step.title}` },
    });
    host.runs.markRunning(run.id, now);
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
    // The runtime itself failed (its CLI, an unreachable or vanished thread):
    // the work was never attempted, so the attempt is handed back and the
    // runtime is backed off instead of the step being charged.
    const runtimeFailure = runtimeFailureKindOf(error);
    if (runtimeFailure) {
      settleRuntimeFailure(
        host,
        { runId: run.id, runtime: target.runtime, kind: runtimeFailure, error: String(error) },
        now,
      );
      host.logger.warn("dispatch hit a runtime failure", {
        stepId: step.id,
        kind: runtimeFailure,
        error: String(error),
      });
      span?.end("error", { runId: run.id, error: String(error).slice(0, 200) });
      return false;
    }
    // A refused prompt is not automatically retryable: a 401 or a bad request
    // will fail the same way three times and waste the attempts.
    const isRetryable = error instanceof ConductorError ? error.isRetryable : true;
    host.runs.finishFailed(run.id, isRetryable, { error: String(error) }, now);
    const details = error instanceof ConductorError ? error.details : undefined;
    if (typeof details === "object" && details !== null && "reauth" in details && details.reauth === true) {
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
