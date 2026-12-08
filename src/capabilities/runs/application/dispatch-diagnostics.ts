import type { Database } from "bun:sqlite";
import { statfsSync } from "node:fs";
import { getActiveLease } from "#src/capabilities/leases/index.ts";
import { resolveTarget } from "#src/capabilities/runs/application/dispatch-target.ts";
import { audit, checkBudget } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { getPlan, getSession } from "#src/engine/store.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { mustExist, parseJson, row as rowOf, rows as rowsOf, toJson } from "#src/shared/core.ts";

/** Every gate that can stop a dispatch. A refusal names one of these. */
export type DispatchGate =
  | "kill_switch"
  | "disk"
  | "plan_not_active"
  | "step_not_ready"
  | "session_missing"
  | "session_detached"
  | "runtime_unknown"
  | "thread_busy"
  | "runtime_unhealthy"
  | "lease_held"
  | "budget_exhausted"
  | "concurrency_limit"
  | "worktree_unsupported"
  | "worktree_failed";

export interface DispatchCheck {
  readonly gate: DispatchGate;
  readonly ok: boolean;
  readonly detail: string;
  readonly since?: number;
}

export type DispatchDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly gate: DispatchGate; readonly detail: string; readonly since?: number };

export interface DispatchExplanation {
  readonly decision: DispatchDecision;
  readonly checks: readonly DispatchCheck[];
}

/** The engine facts a dispatch decision reads; all read-only. */
export interface DispatchFacts {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
  readonly workspaceRoot: string;
  readonly health: ConnectionHealth;
  isKilled(): boolean;
}

/** Local facts only, for activation preflight where no runtime call is safe. */
export type PreflightFacts = Pick<DispatchFacts, "db" | "config" | "now" | "runtime"> & {
  readonly runtimes?: Record<string, RuntimeAdapter>;
  readonly ownerId?: string;
  readonly workspaceRoot?: string;
  readonly killed?: boolean;
};

function failed(gate: DispatchGate, detail: string, since?: number): DispatchCheck {
  return since === undefined ? { gate, ok: false, detail } : { gate, ok: false, detail, since };
}

function passed(gate: DispatchGate, detail: string): DispatchCheck {
  return { gate, ok: true, detail };
}

function dayPeriod(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function budgetGate(reason: string): DispatchGate {
  return reason.includes("concurrency") ? "concurrency_limit" : "budget_exhausted";
}

interface LocalInput {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
  readonly workspaceRoot: string | null;
  readonly killed: boolean;
}

function localChecks(input: LocalInput, step: StepRow): DispatchCheck[] {
  const checks: DispatchCheck[] = [];
  checks.push(input.killed ? failed("kill_switch", "the kill switch is set") : passed("kill_switch", "not set"));

  if (input.workspaceRoot) {
    try {
      const stats = statfsSync(input.workspaceRoot);
      const freeBytes = stats.bavail * stats.bsize;
      const min = input.config.daemon.minFreeBytes;
      checks.push(
        freeBytes < min
          ? failed("disk", `${freeBytes} bytes free, minimum ${min}`)
          : passed("disk", `${freeBytes} bytes free`),
      );
    } catch {
      checks.push(passed("disk", "not measurable"));
    }
  }

  const plan = getPlan(input.db, step.plan_id);
  if (!plan) {
    checks.push(failed("plan_not_active", `plan ${step.plan_id} is missing`));
    return checks;
  }
  checks.push(
    plan.status === "active"
      ? passed("plan_not_active", "plan is active")
      : failed("plan_not_active", `plan is ${plan.status}`),
  );
  checks.push(
    step.status === "ready" || step.status === "repairing"
      ? passed("step_not_ready", `step is ${step.status}`)
      : failed("step_not_ready", `step is ${step.status}`),
  );

  const session = getSession(input.db, plan.session_id);
  if (!session) {
    checks.push(failed("session_missing", `session ${plan.session_id} is missing`));
    return checks;
  }
  checks.push(
    session.detached_at === null
      ? passed("session_detached", `session ${session.id} is attached`)
      : failed("session_detached", `session ${session.id} detached at ${session.detached_at}`),
  );

  const resolved = resolveTarget({ db: input.db, runtime: input.runtime, runtimes: input.runtimes }, step, session);
  if ("error" in resolved) {
    checks.push(failed("runtime_unknown", resolved.error));
    return checks;
  }
  checks.push(passed("runtime_unknown", resolved.adapter.id));

  const lease = getActiveLease(input.db, session.id);
  if (lease && lease.expires_at <= input.now) {
    checks.push(passed("lease_held", `lease ${lease.id} expired, free`));
  } else if (lease && lease.owner_id !== input.ownerId) {
    checks.push(failed("lease_held", `lease held by ${lease.owner_id} until ${lease.expires_at}`));
  } else {
    checks.push(passed("lease_held", lease ? `owned by ${lease.owner_id}` : "free"));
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
  if (!budget) {
    checks.push(passed("budget_exhausted", "no day budget yet"));
    checks.push(passed("concurrency_limit", "no cap recorded yet"));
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
    checks.push(passed("budget_exhausted", "budget has room"));
    checks.push(passed("concurrency_limit", `${running} run(s) in this workspace`));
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
      : passed("thread_busy", `no active run on session ${target.id}`),
  );

  if (!facts.health.isUnhealthy(target.runtime)) {
    checks.push(passed("runtime_unhealthy", `${target.runtime} is reachable`));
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
      checks.push(passed("thread_busy", `runtime session ${target.runtime_session_id} is ${status.status}`));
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

export interface BlockedRecord {
  readonly gate: DispatchGate;
  readonly detail: string;
  readonly since?: number;
  readonly at: number;
}

function blockedJson(decision: DispatchDecision, now: number): string {
  if (decision.ok) return "{}";
  return toJson({
    gate: decision.gate,
    detail: decision.detail,
    ...(decision.since === undefined ? {} : { since: decision.since }),
    at: now,
  });
}

/**
 * Attaches the refusal to every step that could have run, so status and the
 * plan document can name it. Audits once per distinct refusal, not per tick.
 */
export function recordDispatchBlocked(
  db: Database,
  planId: string,
  decision: DispatchDecision,
  now: number,
  action = "dispatch.blocked",
): void {
  if (decision.ok) return;
  const payloadJson = blockedJson(decision, now);
  db.query(
    "UPDATE steps SET dispatch_blocked_json = ?, updated_at = ? WHERE plan_id = ? AND status IN ('ready','repairing')",
  ).run(payloadJson, now, planId);
  // One row per action per minute: the tick repeats every second, a refusal
  // does not need a row every second.
  const last = rowOf<{ at: number | null }>(
    db.query("SELECT MAX(at) AS at FROM audit_log WHERE action = ? AND entity_id = ?").get(action, planId),
  );
  if (last?.at && now - last.at < 60_000) return;
  audit(db, now, "system", action, "plan", planId, undefined, {
    gate: decision.gate,
    detail: decision.detail,
    since: decision.since ?? null,
  });
}

export function clearDispatchBlocked(db: Database, planId: string, now: number): void {
  db.query(
    "UPDATE steps SET dispatch_blocked_json = NULL, updated_at = ? WHERE plan_id = ? AND dispatch_blocked_json IS NOT NULL",
  ).run(now, planId);
}

/** The refusal shown by status and the plan document, if any step carries one. */
export function readDispatchBlocked(
  db: Database,
): { stepKey: string; planId: string; gate: DispatchGate; detail: string; at: number } | null {
  const entry = rowOf<{ key: string; plan_id: string; dispatch_blocked_json: string | null }>(
    db
      .query(
        `SELECT s.key, s.plan_id, s.dispatch_blocked_json FROM steps s
         JOIN plans p ON p.id = s.plan_id
         WHERE p.status IN ('active','blocked') AND s.dispatch_blocked_json IS NOT NULL
         ORDER BY s.priority DESC, s.updated_at DESC LIMIT 1`,
      )
      .get(),
  );
  if (!entry) return null;
  const stored = parseJson<{ gate?: DispatchGate; detail?: string; at?: number } | null>(
    entry.dispatch_blocked_json,
    null,
  );
  if (!stored?.gate) return null;
  return {
    stepKey: entry.key,
    planId: entry.plan_id,
    gate: stored.gate,
    detail: stored.detail ?? "",
    at: stored.at ?? 0,
  };
}

/**
 * A session still marked busy after the stall window, with no run activity
 * since, is stale. Record it once and let the run reaper reconcile it.
 */
export function reapStaleThreads(db: Database, now: number, stallMs: number): number {
  const staleSessions = rowsOf<{ id: string; thread_busy_since: number }>(
    db
      .query(
        "SELECT id, thread_busy_since FROM sessions WHERE thread_busy_since IS NOT NULL AND thread_busy_since <= ?",
      )
      .all(now - stallMs),
  );
  let reaped = 0;
  for (const session of staleSessions) {
    const run = rowOf<{ id: string; updated_at: number }>(
      db
        .query(
          "SELECT id, updated_at FROM runs WHERE session_id = ? AND status IN ('running','queued') ORDER BY id DESC LIMIT 1",
        )
        .get(session.id),
    );
    if (run && run.updated_at > session.thread_busy_since) continue;
    const seen = rowOf<{ at: number }>(
      db
        .query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'thread.stale_running' AND entity_id = ? AND at > ?")
        .get(session.id, now - 60_000),
    );
    if (!seen?.at) {
      audit(db, now, "system", "thread.stale_running", "session", session.id, undefined, {
        busySince: session.thread_busy_since,
        runId: run?.id ?? null,
      });
    }
    db.query("UPDATE sessions SET thread_busy_since = NULL, updated_at = ? WHERE id = ? AND thread_busy_since = ?").run(
      now,
      session.id,
      session.thread_busy_since,
    );
    reaped++;
  }
  return reaped;
}
