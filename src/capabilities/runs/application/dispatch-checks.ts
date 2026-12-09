import { statfsSync } from "node:fs";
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
import { checkSeatQuota } from "#src/capabilities/runs/application/seat-quota.ts";
import { checkBudget } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { getCampaign, getPlan, getSession } from "#src/engine/store.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";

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

  const workspace = rowOf<{ id: string }>(
    input.db.query("SELECT id FROM workspaces WHERE id = ?").get(session.workspace_id),
  );
  if (!workspace) {
    checks.push(failed("budget_exhausted", `workspace ${session.workspace_id} is missing`));
    return checks;
  }
  const budget = rowOf<{ id: string }>(
    input.db
      .query("SELECT id FROM budgets WHERE scope = 'day' AND scope_id = ? AND period = ?")
      .get(workspace.id, dayPeriod(input.now)),
  );
  const campaignId =
    rowOf<{ campaign_id: string | null }>(
      input.db.query("SELECT campaign_id FROM plans WHERE id = ?").get(step.plan_id),
    )?.campaign_id ?? null;
  const campaign = campaignId ? getCampaign(input.db, campaignId) : null;
  const isGraphCampaign = campaign?.mode === "graph";

  if (isGraphCampaign) {
    if (budget) {
      const verdict = checkBudget(input.db, budget.id, { attempts: 1 });
      checks.push(
        verdict.ok
          ? hasPassed("budget_exhausted", "budget has room")
          : failed(budgetGate(verdict.reason ?? "budget exhausted"), verdict.reason ?? "budget exhausted"),
      );
    } else {
      checks.push(hasPassed("budget_exhausted", "no day budget yet"));
    }
    const cohort = rowOf<{ cohort: string | null }>(
      input.db.query("SELECT cohort FROM plans WHERE id = ?").get(step.plan_id),
    )?.cohort;
    const quota = checkSeatQuota({
      db: input.db,
      workspaceId: workspace.id,
      cohort: cohort ?? "default",
      maxActiveSeats: input.config.seats.maxActiveSeats,
      cohortQuota: input.config.seats.cohortQuota,
    });
    checks.push(
      quota.ok
        ? hasPassed(
            "concurrency_limit",
            `workspace ${quota.workspaceSeats}/${input.config.seats.maxActiveSeats}, cohort ${quota.cohortSeats}/${input.config.seats.cohortQuota}`,
          )
        : failed("concurrency_limit", quota.reason),
    );
    return checks;
  }

  if (!budget) {
    checks.push(hasPassed("budget_exhausted", "no day budget yet"));
    checks.push(hasPassed("concurrency_limit", "no cap recorded yet"));
    return checks;
  }
  const runningRuns = rowOf<{ n: number }>(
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
      now: facts.now,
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

  const activeRun = rowOf<{ id: string; started_at: number | null; status: string }>(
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

  if (!facts.health.isUnhealthy(target.runtime)) {
    checks.push(hasPassed("runtime_unhealthy", `${target.runtime} is reachable`));
  } else {
    const state = facts.health.state(target.runtime);
    checks.push(
      failed("runtime_unhealthy", `${target.runtime}: ${state.failures} failure(s)`, state.nextProbeAt || undefined),
    );
  }

  if (activeRun) return { decision: decisionOf(checks), checks };

  try {
    const status = await adapter.getSession(target.runtime_session_id);
    if (status.status === "busy") {
      const fresh = rowOf<{ thread_busy_since: number | null }>(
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
  } catch {
    // An unreadable status is not proof the thread is busy; the send attempt
    // reports the real error if it is.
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
        now: facts.now,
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
