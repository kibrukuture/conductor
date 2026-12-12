import type { Database } from "bun:sqlite";
import { z } from "zod";
import { checkedRow, countRowSchema, jsonOr } from "#src/shared/schema.ts";

const finishErrorSchema = z.object({ check: z.string().nullish(), owner: z.string().nullish() });

const blockedGateSchema = z.object({ gate: z.string().nullish(), detail: z.string().nullish() });

const statusLineRowSchema = z.object({ total: z.number(), done: z.number().nullable() });

/** The facts the status line reads. Every field is optional so a prompt host works. */
export interface StatusLineHost {
  readonly db: Database;
  readonly now?: number | undefined;
  readonly ownerId?: string | undefined;
  isKilled?(): boolean;
}

const planLineSchema = z.object({
  id: z.string(),
  version: z.number(),
  finish_status: z.string(),
  finish_error_json: z.string().nullable(),
  finish_waiting_reason: z.string().nullable(),
});

type PlanLine = z.infer<typeof planLineSchema>;

const stepLineSchema = z.object({
  key: z.string(),
  status: z.string(),
  dispatch_blocked_json: z.string().nullable(),
  stale_reason: z.string().nullable(),
});

const TRANSIENT_GATES = new Set(["thread_busy", "lease_held", "budget_exhausted", "concurrency_limit"]);

function gateClearReason(gate: string): string {
  if (gate === "thread_busy") return "the runtime thread is free";
  if (gate === "lease_held") return "the lease is released";
  if (gate === "budget_exhausted" || gate === "concurrency_limit") return "the budget or concurrency limit resets";
  return "the condition clears";
}

function finishFailure(line: PlanLine, owner: string): string | null {
  if (line.finish_status !== "failed") return null;
  const error = jsonOr(finishErrorSchema, line.finish_error_json, {});
  return `blocked. plan ${line.id} finish failed at ${error.check ?? "the finish"}. ${error.owner ?? owner} must fix.`;
}

const PLAN_FIELDS =
  "id, version, finish_status, finish_error_json, (SELECT finish_waiting_reason FROM plan_finish WHERE plan_id = plans.id) AS finish_waiting_reason";

/**
 * The one status line, built from the database. It is the same line the status
 * command and the tool status result return, and the first line of every step
 * prompt. Driving names the daemon, plan and step. Waiting names the exact
 * condition and when it clears. Blocked names the cause and the owner. Idle
 * says why nothing runs.
 */
export function statusLine(host: StatusLineHost): string {
  const db = host.db;
  const now = host.now ?? Date.now();
  const owner = host.ownerId ?? "daemon";
  if (host.isKilled?.() ?? false) {
    return `Conductor status: blocked. the kill switch is set. ${owner} must resume.`;
  }

  const activePlan = checkedRow(
    planLineSchema,
    db.query(`SELECT ${PLAN_FIELDS} FROM plans WHERE status = 'active' ORDER BY updated_at DESC LIMIT 1`).get(),
  );
  const approvals =
    checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get())?.n ?? 0;

  if (activePlan) {
    const failed = finishFailure(activePlan, owner);
    if (failed) return `Conductor status: ${failed}`;
    if (activePlan.finish_status === "pending" || activePlan.finish_status === "waiting") {
      const reason = activePlan.finish_waiting_reason ? ` ${activePlan.finish_waiting_reason}.` : "";
      return `Conductor status: waiting. plan ${activePlan.id} is in its finish phase and the pull request gate has not passed.${reason} clears when the gate passes and the merge is recorded.`;
    }
    if (approvals > 0) {
      return `Conductor status: waiting. ${approvals} approval(s) pending. clears when ${owner} approves.`;
    }
    const step = checkedRow(
      stepLineSchema,
      db
        .query(
          `SELECT key, status, dispatch_blocked_json, stale_reason FROM steps
           WHERE plan_id = ? AND plan_version = ? AND status IN ('running','verifying','ready','repairing')
           ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'verifying' THEN 1 WHEN 'ready' THEN 2 ELSE 3 END,
                    priority DESC, created_at LIMIT 1`,
        )
        .get(activePlan.id, activePlan.version),
    );
    if (step?.dispatch_blocked_json) {
      const blocked = jsonOr(blockedGateSchema, step.dispatch_blocked_json, {});
      const gate = blocked.gate ?? "a dispatch gate";
      if (TRANSIENT_GATES.has(gate)) {
        return `Conductor status: waiting. plan ${activePlan.id} step ${step.key} is waiting on ${gate}: ${blocked.detail ?? ""}. clears when ${gateClearReason(gate)}.`;
      }
      return `Conductor status: blocked. plan ${activePlan.id} step ${step.key}: ${blocked.detail ?? gate}. ${owner} must fix.`;
    }
    if (step) {
      return `Conductor status: driving. daemon ${owner}. plan ${activePlan.id}. step ${step.key} (${step.status}).`;
    }
    return `Conductor status: driving. daemon ${owner}. plan ${activePlan.id}. no runnable step.`;
  }

  const blockedPlan = checkedRow(
    planLineSchema,
    db
      .query(
        `SELECT ${PLAN_FIELDS} FROM plans WHERE status = 'blocked' AND updated_at > ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(now - 24 * 60 * 60_000),
  );
  if (blockedPlan) {
    const failed = finishFailure(blockedPlan, owner);
    if (failed) return `Conductor status: ${failed}`;
    const blockedStep = checkedRow(
      stepLineSchema,
      db
        .query(
          `SELECT key, status, dispatch_blocked_json, stale_reason FROM steps
           WHERE plan_id = ? AND plan_version = ? AND status = 'blocked'
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(blockedPlan.id, blockedPlan.version),
    );
    const detail = blockedStep?.stale_reason ?? "the plan is blocked";
    const blockedText = blockedStep ? ` plan ${blockedPlan.id} step ${blockedStep.key}:` : ` plan ${blockedPlan.id}:`;
    return `Conductor status: blocked.${blockedText} ${detail}. ${owner} must fix.`;
  }

  if (approvals > 0) {
    return `Conductor status: waiting. ${approvals} approval(s) pending. clears when ${owner} approves.`;
  }
  const total = checkedRow(
    statusLineRowSchema,
    db.query("SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done FROM plans").get(),
  ) ?? { total: 0, done: 0 };
  if (total.total > 0 && total.done === total.total) {
    return "Conductor status: idle. every plan is merged.";
  }
  return "Conductor status: idle. no active plan.";
}
