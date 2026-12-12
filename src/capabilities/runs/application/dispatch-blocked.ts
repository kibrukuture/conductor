import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { DispatchDecision, DispatchGate } from "#src/capabilities/runs/application/dispatch-diagnostics-types.ts";
import { DISPATCH_GATE_LIST } from "#src/capabilities/runs/application/dispatch-diagnostics-types.ts";
import { audit } from "#src/engine/domain.ts";
import { toJson } from "#src/shared/core.ts";
import { checkedRow, checkedRows, jsonOrNull } from "#src/shared/schema.ts";

const storedBlockSchema = z.object({
  gate: z.enum(DISPATCH_GATE_LIST).nullish(),
  detail: z.string().nullish(),
  at: z.number().nullish(),
});

const recordDispatchBlockedRowSchema = z.object({ at: z.number(), gate: z.string().nullable() });

const readDispatchBlockedRowSchema = z.object({
  key: z.string(),
  plan_id: z.string(),
  dispatch_blocked_json: z.string().nullable(),
});

const reapStaleThreadsRowSchema = z.object({ id: z.string(), thread_busy_since: z.number() });

const staleThreadRowSchema = z.object({ id: z.string(), updated_at: z.number() });

const threadActivityRowSchema = z.object({ at: z.number().nullable() });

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
 * plan summary can name it. Audits once per distinct refusal, not per tick.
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
  // The tick repeats every second and a refusal does not need a row every
  // second: one a minute, and one at once when the cause changes.
  const last = checkedRow(
    recordDispatchBlockedRowSchema,
    db
      .query(
        `SELECT at, json_extract(after_json, '$.gate') AS gate FROM audit_log
         WHERE action = ? AND entity_id = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(action, planId),
  );
  if (last && last.gate === decision.gate && now - last.at < 60_000) return;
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

/** The refusal shown by status and the plan summary, if any step carries one. */
export function readDispatchBlocked(
  db: Database,
): { stepKey: string; planId: string; gate: DispatchGate; detail: string; at: number } | null {
  const entry = checkedRow(
    readDispatchBlockedRowSchema,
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
  const stored = jsonOrNull(storedBlockSchema, entry.dispatch_blocked_json);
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
  const staleSessions = checkedRows(
    reapStaleThreadsRowSchema,
    db
      .query(
        "SELECT id, thread_busy_since FROM sessions WHERE thread_busy_since IS NOT NULL AND thread_busy_since <= ?",
      )
      .all(now - stallMs),
  );
  let reaped = 0;
  for (const session of staleSessions) {
    const run = checkedRow(
      staleThreadRowSchema,
      db
        .query(
          "SELECT id, updated_at FROM runs WHERE session_id = ? AND status IN ('running','queued') ORDER BY id DESC LIMIT 1",
        )
        .get(session.id),
    );
    if (run && run.updated_at > session.thread_busy_since) continue;
    const seen = checkedRow(
      threadActivityRowSchema,
      db
        .query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'thread.stale_running' AND entity_id = ? AND at > ?")
        .get(session.id, now - 60_000),
    );
    if (typeof seen?.at !== "number") {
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
