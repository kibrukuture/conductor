import { statfsSync } from "node:fs";
import { z } from "zod";
import { getActiveLease } from "#src/capabilities/leases/index.ts";
import {
  budgetGate,
  type DispatchCheck,
  type DispatchDecision,
  type DispatchExplanation,
  type DispatchFacts,
  dayPeriod,
  failed,
  hasPassed,
  type LocalInput,
  type PreflightFacts,
} from "#src/capabilities/runs/application/dispatch-diagnostics-types.ts";
import { resolveTarget } from "#src/capabilities/runs/application/dispatch-target.ts";
import { checkBudget } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { getPlan, getSession } from "#src/engine/store.ts";
import { type ConnectionHealth, type HealthState, threadHealthId } from "#src/runtime/health.ts";
import { messageOf, mustExist } from "#src/shared/core.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";

const dispatchTraceRowSchema = z.object({ id: z.string(), started_at: z.number().nullable(), status: z.string() });

const busyThreadRowSchema = z.object({ thread_busy_since: z.number().nullable() });

function localChecks(input: LocalInput, step: StepRow): DispatchCheck[] {
  const checks: DispatchCheck[] = [];
  checks.push(input.killed ? failed("kill_switch", "the kill switch is set") : hasPassed("kill_switch", "not set"));

  if (input.workspaceRoot) {
    try {
      const stats = statfsSync(input.workspaceRoot);
      const freeBytes = stats.bavail * stats.bsize;
      const min = input.config.daemon.minFreeBytes;
      checks.push(
        freeBytes < min
          ? failed("disk", `${freeBytes} bytes free, minimum ${min}`)
          : hasPassed("disk", `${freeBytes} bytes free`),
      );
    } catch {
      checks.push(hasPassed("disk", "not measurable"));
    }
  }

  const plan = getPlan(input.db, step.plan_id);
  if (!plan) {
    checks.push(failed("plan_not_active", `plan ${step.plan_id} is missing`));
    return checks;
  }
  checks.push(
    plan.status === "active"
      ? hasPassed("plan_not_active", "plan is active")
      : failed("plan_not_active", `plan is ${plan.status}`),
  );
  checks.push(
    step.status === "ready" || step.status === "repairing"
      ? hasPassed("step_not_ready", `step is ${step.status}`)
      : failed("step_not_ready", `step is ${step.status}`),
  );

  const session = getSession(input.db, plan.session_id);
  if (!session) {
    checks.push(failed("session_missing", `session ${plan.session_id} is missing`));
    return checks;
  }
  checks.push(
    session.detached_at === null
      ? hasPassed("session_detached", `session ${session.id} is attached`)
      : failed("session_detached", `session ${session.id} detached at ${session.detached_at}`),
  );

  const resolved = resolveTarget({ db: input.db, runtime: input.runtime, runtimes: input.runtimes }, step, session);
  if ("error" in resolved) {
    checks.push(failed("runtime_unknown", resolved.error));
    return checks;
  }
  checks.push(hasPassed("runtime_unknown", resolved.adapter.id));
  const { target } = resolved;
  const lease = getActiveLease(input.db, target.id);
  if (lease && lease.expires_at <= input.now) {
    checks.push(hasPassed("lease_held", `lease ${lease.id} expired, free`));
  } else if (lease && lease.owner_id !== input.ownerId) {
    checks.push(failed("lease_held", `lease held by ${lease.owner_id} until ${lease.expires_at}`));
  } else {
    checks.push(hasPassed("lease_held", lease ? `owned by ${lease.owner_id}` : "free"));
  }

  const workspace = checkedRow(
    idRowSchema,
    input.db.query("SELECT id FROM workspaces WHERE id = ?").get(session.workspace_id),
  );
  if (!workspace) {
    checks.push(failed("budget_exhausted", `workspace ${session.workspace_id} is missing`));
    return checks;
  }
  const budget = checkedRow(
    idRowSchema,
    input.db
      .query("SELECT id FROM budgets WHERE scope = 'day' AND scope_id = ? AND period = ?")
      .get(workspace.id, dayPeriod(input.now)),
  );
  if (!budget) {
    checks.push(hasPassed("budget_exhausted", "no day budget yet"));
    checks.push(hasPassed("concurrency_limit", "no cap recorded yet"));
    return checks;
  }
  const runningRuns = checkedRow(
    countRowSchema,
    input.db
      .query(
        `SELECT COUNT(*) AS n FROM runs WHERE status IN ('running','uncertain')
         AND session_id IN (SELECT id FROM sessions WHERE workspace_id = ?)`,
      )
      .get(workspace.id),
  );
  const running = runningRuns?.n ?? 0;
  const verdict = checkBudget(input.db, budget.id, { concurrent: running, attempts: 1 });
  if (verdict.ok) {
    checks.push(hasPassed("budget_exhausted", "budget has room"));
    checks.push(hasPassed("concurrency_limit", `${running} run(s) in this workspace`));
  } else {
    const gate = budgetGate(verdict.reason ?? "budget exhausted");
    checks.push(failed(gate, verdict.reason ?? "budget exhausted"));
  }
  return checks;
}

/**
 * What dispatch waits for: the runtime until something proves it works again,
 * or this one conversation until its backoff has passed. Trying is the only
 * way to learn whether a conversation works, so its wait ends by itself.
 */
function healthHold(health: ConnectionHealth, runtime: string, sessionId: string, now: number): HealthState | null {
  if (health.isUnhealthy(runtime)) return health.state(runtime);
  const threadState = health.state(threadHealthId(sessionId));
  return threadState.unhealthy && now < threadState.nextProbeAt ? threadState : null;
}

function decisionOf(checks: readonly DispatchCheck[]): DispatchDecision {
  const blocked = checks.find((check) => !check.ok);
  if (!blocked) return { ok: true };
  return blocked.since === undefined
    ? { ok: false, gate: blocked.gate, detail: blocked.detail }
    : { ok: false, gate: blocked.gate, detail: blocked.detail, since: blocked.since };
}

/**
 * The full trace, with the runtime checks that need I/O. Used by
 * `conductor why` and by dispatch itself.
 */
export async function dispatchTrace(facts: DispatchFacts, step: StepRow): Promise<DispatchExplanation> {
  const checks = localChecks(
    {
      db: facts.db,
      config: facts.config,
      now: facts.now(),
      runtime: facts.runtime,
      runtimes: facts.runtimes,
      ownerId: facts.ownerId,
      workspaceRoot: facts.workspaceRoot,
      killed: facts.isKilled(),
    },
    step,
  );
  const localDecision = decisionOf(checks);
  if (
    !localDecision.ok &&
    localDecision.gate !== "lease_held" &&
    localDecision.gate !== "budget_exhausted" &&
    localDecision.gate !== "concurrency_limit"
  ) {
    return { decision: localDecision, checks };
  }

  const plan = mustExist(getPlan(facts.db, step.plan_id), "row");
  const session = mustExist(getSession(facts.db, plan.session_id), "row");
  const resolved = resolveTarget({ db: facts.db, runtime: facts.runtime, runtimes: facts.runtimes }, step, session);
  if ("error" in resolved) return { decision: localDecision, checks };
  const { adapter, target } = resolved;

  const activeRun = checkedRow(
    dispatchTraceRowSchema,
    facts.db
      .query(
        "SELECT id, started_at, status FROM runs WHERE session_id = ? AND status IN ('queued','running','uncertain') ORDER BY id DESC LIMIT 1",
      )
      .get(target.id),
  );
  checks.push(
    activeRun
      ? failed(
          "thread_busy",
          `run ${activeRun.id} is ${activeRun.status} on session ${target.id}`,
          activeRun.started_at ?? undefined,
        )
      : hasPassed("thread_busy", `no active run on session ${target.id}`),
  );

  const waitState = healthHold(facts.health, target.runtime, target.id, facts.now());
  checks.push(
    waitState
      ? failed(
          "runtime_unhealthy",
          `${target.runtime}: ${waitState.reason ?? "not reachable"} (failed ${waitState.failures} time(s), next try ${new Date(waitState.nextProbeAt).toISOString()})`,
          waitState.unhealthySince ?? undefined,
        )
      : hasPassed("runtime_unhealthy", `${target.runtime} is reachable`),
  );

  if (activeRun) return { decision: decisionOf(checks), checks };

  try {
    const status = await adapter.getSession(target.runtime_session_id);
    if (status.status === "busy") {
      const fresh = checkedRow(
        busyThreadRowSchema,
        facts.db.query("SELECT thread_busy_since FROM sessions WHERE id = ?").get(target.id),
      );
      checks.push(
        failed(
          "thread_busy",
          `runtime session ${target.runtime_session_id} is busy`,
          fresh?.thread_busy_since ?? undefined,
        ),
      );
    } else {
      checks.push(hasPassed("thread_busy", `runtime session ${target.runtime_session_id} is ${status.status}`));
    }
  } catch (error) {
    // Not proof the thread is busy: the send attempt reports the real error if it is.
    checks.push(hasPassed("thread_busy", `the status could not be read: ${messageOf(error)}`));
  }

  return { decision: decisionOf(checks), checks };
}

export async function explainDispatch(facts: DispatchFacts, step: StepRow): Promise<DispatchDecision> {
  return (await dispatchTrace(facts, step)).decision;
}

/** Synchronous local gates, used when a plan is activated. */
export function preflightDispatch(facts: PreflightFacts, step: StepRow): DispatchDecision {
  return decisionOf(
    localChecks(
      {
        db: facts.db,
        config: facts.config,
        now: facts.now(),
        runtime: facts.runtime,
        runtimes: facts.runtimes ?? {},
        ownerId: facts.ownerId ?? "preflight",
        workspaceRoot: facts.workspaceRoot ?? null,
        killed: facts.killed ?? false,
      },
      step,
    ),
  );
}
