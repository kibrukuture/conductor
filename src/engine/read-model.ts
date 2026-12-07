import type { Database } from "bun:sqlite";
import { listPlans as listPlanRows } from "../capabilities/plans/index";
import type { Metrics } from "../telemetry/metrics";
import type { SearchHit } from "./domain";
import {
  getTask as getTaskRow,
  listTasks as listTaskRows,
  recall as recallRows,
  remember as rememberRow,
  searchIndex,
  setTaskStatus,
} from "./domain";
import type { PlanRow, TaskRow } from "./rows";

/** Read-only views for the agent and the status command. */
export interface ReadModelHost {
  readonly db: Database;
  readonly workspaceRoot: string;
  readonly ownerId: string;
  readonly metrics?: Metrics;
  readonly now: number;
  isKilled(): boolean;
}

export function status(host: ReadModelHost): Record<string, unknown> {
  const counts = host.db
    .query(
      `SELECT
         (SELECT COUNT(*) FROM plans WHERE status = 'active') AS active_plans,
         (SELECT COUNT(*) FROM steps WHERE status = 'ready') AS ready_steps,
         (SELECT COUNT(*) FROM steps WHERE status = 'running') AS running_steps,
         (SELECT COUNT(*) FROM steps WHERE status = 'blocked') AS blocked_steps,
         (SELECT COUNT(*) FROM runs WHERE status = 'uncertain') AS uncertain_runs,
         (SELECT COUNT(*) FROM approvals WHERE status = 'pending') AS pending_approvals,
         (SELECT COUNT(*) FROM outbox WHERE status = 'pending') AS outbox_pending`,
    )
    .get() as Record<string, number>;
  return {
    daemon: host.ownerId,
    workspaceRoot: host.workspaceRoot,
    killed: host.isKilled(),
    ...counts,
  };
}

export function listPlans(host: ReadModelHost): PlanRow[] {
  return listPlanRows(host.db);
}

export function listTasks(host: ReadModelHost): TaskRow[] {
  return listTaskRows(host.db);
}

export function getTask(host: ReadModelHost, id: string): TaskRow | null {
  return getTaskRow(host.db, id);
}

export function remember(
  host: ReadModelHost,
  input: { workspaceId: string; planId?: string | null; kind: string; text: string; tags?: string[] },
) {
  return rememberRow(host.db, { ...input, now: host.now });
}

export function recall(host: ReadModelHost, query: string, options: { workspaceId: string; limit?: number }) {
  return recallRows(host.db, query, options);
}

export function recentRuns(host: ReadModelHost, limit = 20): Record<string, unknown>[] {
  const capped = Math.min(Math.max(1, Math.floor(limit)), 100);
  return host.db
    .query(
      `SELECT r.id, r.status, r.attempt, r.started_at AS startedAt, r.ended_at AS endedAt,
         s.key AS stepKey, s.title AS stepTitle, p.id AS planId, p.title AS planTitle
       FROM runs r JOIN steps s ON s.id = r.step_id JOIN plans p ON p.id = s.plan_id
       ORDER BY r.rowid DESC LIMIT ?`,
    )
    .all(capped) as Record<string, unknown>[];
}

export function recentEvents(host: ReadModelHost, limit = 20): Record<string, unknown>[] {
  const capped = Math.min(Math.max(1, Math.floor(limit)), 100);
  return host.db
    .query(
      `SELECT id, source, type, status, received_at AS receivedAt, processed_at AS processedAt, last_error AS lastError
       FROM events ORDER BY rowid DESC LIMIT ?`,
    )
    .all(capped) as Record<string, unknown>[];
}

export function metricsSnapshot(host: ReadModelHost): {
  counters: Record<string, number>;
  gauges: Record<string, number>;
  note?: string;
} {
  if (!host.metrics) return { counters: {}, gauges: {}, note: "metrics are not configured" };
  return host.metrics.snapshot();
}

export function search(
  host: ReadModelHost,
  query: string,
  options: { kind?: string; limit?: number } = {},
): SearchHit[] {
  return searchIndex(host.db, query, options);
}

export function updateTaskStatus(
  host: ReadModelHost,
  id: string,
  status: Parameters<typeof setTaskStatus>[2],
): TaskRow {
  return setTaskStatus(host.db, id, status, host.now);
}
