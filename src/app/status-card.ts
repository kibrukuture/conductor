import type { Conductor } from "#src/engine/service.ts";
import { type StatusPlan, statusPlans } from "#src/engine/status-model.ts";
import { parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

/**
 * The compact live status surface. It is part of the daemon: the same process
 * that drives plans serves the page and its JSON, so the card cannot drift from
 * the engine and no second loop is needed. Read-only and localhost-only.
 */

interface CardCounts {
  readonly activePlans: number;
  readonly readySteps: number;
  readonly runningSteps: number;
  readonly blockedSteps: number;
  readonly pendingApprovals: number;
  readonly uncertainRuns: number;
}

interface CardEvent {
  readonly action: string;
  readonly at: number;
}

interface CardBlocker {
  readonly plan: string;
  readonly step: string;
  readonly reason: string;
}

interface CardError {
  readonly at: number;
  readonly action: string;
  readonly detail: string;
}

type CardState = "killed" | "driving" | "blocked" | "waiting" | "idle";

interface CardSnapshot {
  readonly now: number;
  readonly daemon: { readonly pid: number; readonly isKilled: boolean; readonly state: CardState };
  readonly counts: CardCounts;
  readonly mergedCount: number;
  readonly plans: readonly StatusPlan[];
  readonly blockers: readonly CardBlocker[];
  readonly errors: readonly CardError[];
  readonly attention: readonly string[];
  readonly blockedCount: number;
  readonly isAllDone: boolean;
  readonly lastEvent: CardEvent | null;
}

export function statusSnapshot(conductor: Conductor): CardSnapshot {
  const db = conductor.db;
  const now = conductor.clock.now();
  const isKillSet = conductor.isKilled();
  const counts = rowOf<CardCounts>(
    db
      .query(
        `SELECT
          (SELECT COUNT(*) FROM plans WHERE status = 'active') AS activePlans,
          (SELECT COUNT(*) FROM steps s JOIN plans p ON p.id = s.plan_id AND s.plan_version = p.version
           WHERE s.status = 'ready' AND p.status = 'active') AS readySteps,
          (SELECT COUNT(*) FROM steps s JOIN plans p ON p.id = s.plan_id AND s.plan_version = p.version
           WHERE s.status = 'running') AS runningSteps,
          (SELECT COUNT(*) FROM steps s JOIN plans p ON p.id = s.plan_id AND s.plan_version = p.version
           WHERE s.status = 'blocked' AND p.status IN ('active','blocked')) AS blockedSteps,
          (SELECT COUNT(*) FROM approvals WHERE status = 'pending') AS pendingApprovals,
          (SELECT COUNT(*) FROM runs WHERE status = 'uncertain') AS uncertainRuns`,
      )
      .get(),
  ) ?? {
    activePlans: 0,
    readySteps: 0,
    runningSteps: 0,
    blockedSteps: 0,
    pendingApprovals: 0,
    uncertainRuns: 0,
  };
  const plans = statusPlans(db, now);
  const lastEvent = rowOf<CardEvent>(db.query("SELECT action, at FROM audit_log ORDER BY at DESC LIMIT 1").get());
  const blockerList = rowsOf<{ plan_id: string; title: string; key: string; dispatch_blocked_json: string }>(
    db
      .query(
        `SELECT s.plan_id, p.title, s.key, s.dispatch_blocked_json
         FROM steps s JOIN plans p ON p.id = s.plan_id
         WHERE s.dispatch_blocked_json IS NOT NULL AND s.status IN ('ready','pending')
           AND s.plan_version = p.version AND p.status IN ('active','blocked','paused')
         ORDER BY s.updated_at DESC LIMIT 4`,
      )
      .all(),
  ).map((entry) => {
    const blocked = parseJson<{ gate?: string; detail?: string }>(entry.dispatch_blocked_json, {});
    return {
      plan: entry.title,
      step: entry.key,
      reason: [blocked.gate, blocked.detail].filter(Boolean).join(": ") || "dispatch blocked",
    };
  });
  const errors = rowsOf<{ at: number; action: string; after_json: string | null }>(
    db
      .query(
        `SELECT at, action, after_json FROM audit_log
         WHERE action LIKE '%failed%' OR action LIKE '%blocked%' OR action LIKE '%killed%'
            OR action LIKE '%uncertain%' OR action LIKE '%stale%'
         ORDER BY at DESC LIMIT 4`,
      )
      .all(),
  ).map((entry) => {
    const detail = parseJson<Record<string, unknown>>(entry.after_json ?? "{}", {});
    const reason = [detail["summary"], detail["reason"], detail["detail"], detail["failure"]].find(
      (value) => typeof value === "string" && value.length > 0,
    );
    return { at: entry.at, action: entry.action, detail: typeof reason === "string" ? reason : "" };
  });
  const attentionList = plans
    .filter((plan) => plan.status === "blocked" || (plan.status === "active" && plan.currentStatus === "blocked"))
    .map((plan) => `${plan.title}: ${plan.currentStep ?? "blocked"}`);
  const blockedPlanCount = plans.filter((plan) => plan.status === "blocked").length;
  const blockedCount =
    rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'blocked'").get())?.n ?? 0;
  const state: CardState = isKillSet
    ? "killed"
    : counts.activePlans > 0
      ? "driving"
      : blockedPlanCount > 0
        ? "blocked"
        : counts.pendingApprovals > 0
          ? "waiting"
          : "idle";
  const isAllDone =
    plans.length > 0 &&
    plans.every((plan) => plan.status === "done") &&
    (rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plans WHERE status NOT IN ('done','cancelled')").get())
      ?.n ?? 0) === 0;
  const isQuiet = state === "idle";
  const mergedCount =
    rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM truth_events WHERE event = 'plan.merged'").get())?.n ?? 0;
  return {
    now,
    daemon: { pid: process.pid, isKilled: isKillSet, state },
    counts,
    mergedCount,
    plans,
    blockers: blockerList,
    errors: isQuiet ? [] : errors,
    attention: isQuiet ? [] : attentionList,
    blockedCount,
    isAllDone,
    lastEvent,
  };
}
