import type { Database } from "bun:sqlite";
import { parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

/**
 * The card's engine facts: counts, blockers, errors and the last event. They
 * live here so the card page is a renderer and never queries plan state itself.
 */

export interface StatusCounts {
  readonly activePlans: number;
  readonly readySteps: number;
  readonly runningSteps: number;
  readonly blockedSteps: number;
  readonly pendingApprovals: number;
  readonly uncertainRuns: number;
  readonly draftPlans: number;
}

export interface StatusBlocker {
  readonly plan: string;
  readonly step: string;
  readonly reason: string;
}

export interface StatusError {
  readonly at: number;
  readonly action: string;
  readonly detail: string;
}

export interface StatusEvent {
  readonly action: string;
  readonly at: number;
}

export function statusCounts(db: Database): StatusCounts {
  return (
    rowOf<StatusCounts>(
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
            (SELECT COUNT(*) FROM runs WHERE status = 'uncertain') AS uncertainRuns,
            (SELECT COUNT(*) FROM plans WHERE status = 'draft') AS draftPlans`,
        )
        .get(),
    ) ?? {
      activePlans: 0,
      readySteps: 0,
      runningSteps: 0,
      blockedSteps: 0,
      pendingApprovals: 0,
      uncertainRuns: 0,
      draftPlans: 0,
    }
  );
}

export function statusBlockers(db: Database): StatusBlocker[] {
  return rowsOf<{ plan_id: string; title: string; key: string; dispatch_blocked_json: string }>(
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
}

export function statusErrors(db: Database): StatusError[] {
  return rowsOf<{ at: number; action: string; after_json: string | null }>(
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
}

export function statusLastEvent(db: Database): StatusEvent | null {
  return rowOf<StatusEvent>(db.query("SELECT action, at FROM audit_log ORDER BY at DESC LIMIT 1").get());
}

export function statusMergedCount(db: Database): number {
  return (
    rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM truth_events WHERE event = 'plan.merged'").get())?.n ?? 0
  );
}

export function statusBlockedPlanCount(db: Database): number {
  return rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plans WHERE status = 'blocked'").get())?.n ?? 0;
}

/** Plans that are neither done nor cancelled. */
export function statusOpenPlanCount(db: Database): number {
  return (
    rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plans WHERE status NOT IN ('done','cancelled')").get())
      ?.n ?? 0
  );
}
