import type { Database } from "bun:sqlite";
import { z } from "zod";
import { listPlans as listPlanRows } from "#src/capabilities/plans/index.ts";
import { readDispatchBlocked } from "#src/capabilities/runs/index.ts";
import { stewardStatus } from "#src/capabilities/steward/index.ts";
import type { SearchHit } from "#src/engine/domain.ts";
import {
  getBudgetByScope,
  getTask as getTaskRow,
  listTasks as listTaskRows,
  recall as recallRows,
  remember as rememberRow,
  searchIndex,
  setTaskStatus,
} from "#src/engine/domain.ts";
import type { PlanRow, TaskRow } from "#src/engine/rows.ts";
import { statusLine } from "#src/engine/status-line.ts";
import { statusPlans } from "#src/engine/status-model.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";

const statusRowSchema = z.object({ plan_id: z.string(), branch: z.string(), base_commit: z.string().nullable() });

const statusThreadRowSchema = z.object({ thread_busy_since: z.number().nullable() });

const statusLeaseRowSchema = z.object({ owner_id: z.string() });

const countsRowSchema = z.record(z.string(), z.number());

const recentRunRowSchema = z.object({
  id: z.string(),
  status: z.string(),
  attempt: z.number(),
  startedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  stepKey: z.string(),
  stepTitle: z.string(),
  planId: z.string(),
  planTitle: z.string(),
});

const recentEventRowSchema = z.object({
  id: z.string(),
  source: z.string(),
  type: z.string(),
  status: z.string(),
  receivedAt: z.number(),
  processedAt: z.number().nullable(),
  lastError: z.string().nullable(),
});

/** Read-only views for the agent and the status command. */
export interface ReadModelHost {
  readonly db: Database;
  readonly workspaceRoot: string;
  readonly ownerId: string;
  readonly metrics?: Metrics;
  now(): number;
  readonly health?: ConnectionHealth;
  readonly runtime?: { id: string };
  isKilled(): boolean;
}

export function status(host: ReadModelHost): Record<string, unknown> {
  const counts = mustExist(
    checkedRow(
      countsRowSchema,
      host.db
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
        .get(),
    ),
    "row",
  );
  const workspace = checkedRow(
    idRowSchema,
    host.db.query("SELECT id FROM workspaces WHERE root_path = ?").get(host.workspaceRoot),
  );
  const activeBranchList = checkedRows(
    statusRowSchema,
    host.db
      .query(
        "SELECT id AS plan_id, branch, base_commit FROM plans WHERE status = 'active' AND branch IS NOT NULL ORDER BY created_at",
      )
      .all(),
  );
  const period = new Date(host.now()).toISOString().slice(0, 10);
  const budget = workspace ? getBudgetByScope(host.db, "day", workspace.id, period) : null;
  const thread = checkedRow(
    statusThreadRowSchema,
    host.db.query("SELECT thread_busy_since FROM sessions ORDER BY updated_at DESC, created_at DESC LIMIT 1").get(),
  );
  const lease = checkedRow(
    statusLeaseRowSchema,
    host.db
      .query(
        "SELECT owner_id FROM leases WHERE released_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(host.now()),
  );
  const health = host.health && host.runtime ? host.health.state(host.runtime.id) : null;
  return {
    daemon: host.ownerId,
    statusLine: statusLine(host),
    workspaceRoot: host.workspaceRoot,
    killed: host.isKilled(),
    steward: workspace ? stewardStatus(host.db, workspace.id, host.now()) : null,
    ...counts,
    active_plan_branches: activeBranchList,
    plans: statusPlans(host.db, host.now()),
    budget_period: period,
    budget_attempts_used: budget?.used_attempts ?? null,
    budget_attempts_max: budget?.max_attempts ?? null,
    budget_tokens_used: budget?.used_tokens ?? null,
    budget_tokens_max: budget?.max_tokens ?? null,
    budget_minutes_used: budget?.used_minutes ?? null,
    budget_minutes_max: budget?.max_minutes ?? null,
    budget_concurrent_max: budget?.max_concurrent ?? null,
    budget: budget
      ? {
          period,
          scope: budget.scope,
          attemptsUsed: budget.used_attempts,
          attemptsMax: budget.max_attempts,
          tokensUsed: budget.used_tokens,
          tokensMax: budget.max_tokens,
          minutesUsed: budget.used_minutes,
          minutesMax: budget.max_minutes,
          concurrentMax: budget.max_concurrent,
        }
      : null,
    dispatch_blocked: readDispatchBlocked(host.db),
    thread_status: thread ? (thread.thread_busy_since === null ? "idle" : "busy") : "none",
    thread_busy_since: thread?.thread_busy_since ?? null,
    lease_owner: lease?.owner_id ?? null,
    runtime_health: health
      ? {
          id: host.runtime?.id ?? null,
          unhealthy: health.unhealthy,
          failures: health.failures,
          nextProbeAt: health.nextProbeAt,
        }
      : null,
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
  input: {
    workspaceId: string;
    planId?: string | null | undefined;
    kind: string;
    text: string;
    tags?: string[] | undefined;
  },
) {
  return rememberRow(host.db, { ...input, now: host.now() });
}

export function recall(
  host: ReadModelHost,
  query: string,
  options: { workspaceId: string; limit?: number | undefined },
) {
  return recallRows(host.db, query, options);
}

export function recentRuns(host: ReadModelHost, limit = 20): Record<string, unknown>[] {
  const capped = Math.min(Math.max(1, Math.floor(limit)), 100);
  return checkedRows(
    recentRunRowSchema,
    host.db
      .query(
        `SELECT r.id, r.status, r.attempt, r.started_at AS startedAt, r.ended_at AS endedAt,
         s.key AS stepKey, s.title AS stepTitle, p.id AS planId, p.title AS planTitle
       FROM runs r JOIN steps s ON s.id = r.step_id JOIN plans p ON p.id = s.plan_id
       ORDER BY r.rowid DESC LIMIT ?`,
      )
      .all(capped),
  );
}

export function recentEvents(host: ReadModelHost, limit = 20): Record<string, unknown>[] {
  const capped = Math.min(Math.max(1, Math.floor(limit)), 100);
  return checkedRows(
    recentEventRowSchema,
    host.db
      .query(
        `SELECT id, source, type, status, received_at AS receivedAt, processed_at AS processedAt, last_error AS lastError
       FROM events ORDER BY rowid DESC LIMIT ?`,
      )
      .all(capped),
  );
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
  options: { kind?: string | undefined; limit?: number | undefined } = {},
): SearchHit[] {
  return searchIndex(host.db, query, options);
}

export function updateTaskStatus(
  host: ReadModelHost,
  id: string,
  status: Parameters<typeof setTaskStatus>[2],
): TaskRow {
  return setTaskStatus(host.db, id, status, host.now());
}
