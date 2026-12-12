import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { FinishStatus } from "#src/capabilities/plans/domain/plan.ts";
import { FINISH_STATUS_LIST } from "#src/capabilities/plans/domain/plan.ts";
import { ConductorError, toJson } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, jsonOr } from "#src/shared/schema.ts";

const finishGateSchema = z.object({ runUrl: z.string().nullish(), startedAt: z.number().nullish() });

/**
 * The one finish record. Every plan has exactly one row, created in the same
 * transaction as the plan. The record is the authority; the two plans columns
 * are written only here, in the same transaction, for old readers.
 */

export const planFinishRowSchema = z.object({
  plan_id: z.string(),
  finish_status: z.enum(FINISH_STATUS_LIST),
  finish_error_json: z.string().nullable(),
  finish_started_at: z.number().nullable(),
  finish_waiting_reason: z.string().nullable(),
  finish_next_retry_at: z.number().nullable(),
  finish_pr_json: z.string().nullable(),
  finish_gate_json: z.string().nullable(),
  finish_merge_commit: z.string().nullable(),
  finish_merged_at: z.number().nullable(),
  finish_branch_deleted_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type PlanFinishRow = z.infer<typeof planFinishRowSchema>;

export interface FinishCheck {
  readonly check: string;
  readonly owner: string;
  readonly reason?: string;
}

export interface FinishDetails {
  readonly startedAt?: number | null;
  readonly waitingReason?: string | null;
  readonly nextRetryAt?: number | null;
  readonly prJson?: string | null;
  readonly gateJson?: string | null;
  readonly mergeCommit?: string | null;
  readonly mergedAt?: number | null;
  readonly branchDeletedAt?: number | null;
  readonly failureKind?: string | null;
  readonly attempts?: number | null;
  readonly lastHead?: string | null;
}

const FINISH_FIELDS = `plan_id, finish_status, finish_error_json, finish_started_at, finish_waiting_reason,
  finish_next_retry_at, finish_pr_json, finish_gate_json, finish_merge_commit, finish_merged_at,
  finish_branch_deleted_at, created_at, updated_at`;

/** The allowed predecessors of each finish status. Work is none. */
const FROM_STATUS: Record<FinishStatus, readonly FinishStatus[]> = {
  none: [],
  pending: ["none", "failed"],
  waiting: ["pending"],
  merged: ["pending", "waiting", "failed"],
  failed: ["none", "pending", "waiting"],
};

export function getPlanFinish(db: Database, planId: string): PlanFinishRow | null {
  return checkedRow(
    planFinishRowSchema,
    db.query(`SELECT ${FINISH_FIELDS} FROM plan_finish WHERE plan_id = ?`).get(planId),
  );
}

/** A real plan without a record is a broken plan, never a special case. */
export function requirePlanFinish(db: Database, planId: string): PlanFinishRow {
  const record = getPlanFinish(db, planId);
  if (!record) throw new ConductorError("not_found", `plan ${planId} has no finish record`);
  return record;
}

/** Creates the none row. Called in the plan transaction; safe to retry. */
export function ensurePlanFinish(db: Database, planId: string, now: number): PlanFinishRow {
  db.query(
    "INSERT INTO plan_finish (plan_id, finish_status, created_at, updated_at) VALUES (?, 'none', ?, ?) ON CONFLICT(plan_id) DO NOTHING",
  ).run(planId, now, now);
  return requirePlanFinish(db, planId);
}

/** Writes the observed facts. Status moves only through setPlanFinishStatus. */
export function recordFinishDetails(db: Database, planId: string, finishDetails: FinishDetails, now: number): void {
  requirePlanFinish(db, planId);
  const sets: string[] = ["updated_at = ?"];
  const bindings: (string | number | null)[] = [now];
  const fields = [
    ["startedAt", "finish_started_at"],
    ["waitingReason", "finish_waiting_reason"],
    ["nextRetryAt", "finish_next_retry_at"],
    ["prJson", "finish_pr_json"],
    ["gateJson", "finish_gate_json"],
    ["mergeCommit", "finish_merge_commit"],
    ["mergedAt", "finish_merged_at"],
    ["branchDeletedAt", "finish_branch_deleted_at"],
    ["failureKind", "failure_kind"],
    ["attempts", "attempts"],
    ["lastHead", "last_head"],
  ] as const;
  for (const [key, column] of fields) {
    const entry = finishDetails[key];
    if (entry === undefined) continue;
    sets.push(`${column} = ?`);
    bindings.push(entry);
  }
  if (finishDetails.nextRetryAt !== undefined) {
    sets.push("next_retry_at = ?");
    bindings.push(finishDetails.nextRetryAt);
  }
  db.query(`UPDATE plan_finish SET ${sets.join(", ")} WHERE plan_id = ?`).run(...bindings, planId);
}

export interface FinishPullRequest {
  readonly number: number;
  readonly url: string;
  readonly headSha: string;
}

export interface FinishGateState {
  readonly status: string;
  readonly runUrl: string | null;
  readonly startedAt: number | null;
}

/** The observed gate run, kept so the waiting row can name it. */
export function recordFinishGate(db: Database, planId: string, gateState: FinishGateState, now: number): void {
  recordFinishDetails(
    db,
    planId,
    { gateJson: toJson({ status: gateState.status, runUrl: gateState.runUrl, startedAt: gateState.startedAt }) },
    now,
  );
}

/** The engine entered the finish. */
export function recordFinishAttempt(db: Database, planId: string, now: number): void {
  const record = requirePlanFinish(db, planId);
  if (record.finish_started_at !== null) return;
  recordFinishDetails(db, planId, { startedAt: now }, now);
}

/** The pull request exists and its gate is still running. */
export function recordFinishWaiting(
  db: Database,
  planId: string,
  pullRequest: FinishPullRequest,
  now: number,
  gateState?: FinishGateState,
): void {
  recordFinishDetails(
    db,
    planId,
    {
      waitingReason: `pull request ${pullRequest.number} gate is pending`,
      prJson: toJson({ ...pullRequest, state: "open" }),
      gateJson: toJson(
        gateState
          ? { status: gateState.status, runUrl: gateState.runUrl, startedAt: gateState.startedAt }
          : { status: "pending", runUrl: null, startedAt: null },
      ),
    },
    now,
  );
}

/** The gate passed, the merge landed on the base and the branch is gone. */
export function recordFinishMerge(
  db: Database,
  planId: string,
  pullRequest: FinishPullRequest | null,
  mergeCommit: string,
  now: number,
): void {
  const record = requirePlanFinish(db, planId);
  const mergedAt = record.finish_merged_at ?? now;
  const branchDeletedAt = record.finish_branch_deleted_at ?? now;
  const gate = jsonOr(finishGateSchema, record.finish_gate_json, {});
  recordFinishDetails(
    db,
    planId,
    {
      prJson: toJson({
        number: pullRequest?.number ?? 0,
        url: pullRequest?.url ?? "",
        headSha: pullRequest?.headSha ?? "",
        state: "merged",
      }),
      gateJson: toJson({ status: "success", runUrl: gate.runUrl ?? null, startedAt: gate.startedAt ?? null }),
      mergeCommit,
      mergedAt,
      branchDeletedAt,
    },
    now,
  );
}

/** The branch adds no commit the base lacks: the plan landed with no change. */
export function recordFinishNoChange(db: Database, planId: string, head: string, now: number): void {
  const record = requirePlanFinish(db, planId);
  const mergedAt = record.finish_merged_at ?? now;
  const branchDeletedAt = record.finish_branch_deleted_at ?? now;
  recordFinishDetails(
    db,
    planId,
    {
      prJson: toJson({ number: 0, url: "", headSha: head, state: "none" }),
      gateJson: toJson({ status: "none", runUrl: null, startedAt: null }),
      mergeCommit: head,
      mergedAt,
      branchDeletedAt,
    },
    now,
  );
}

/**
 * The only status writer. The record and the plans compatibility columns move
 * together or not at all; a plan without a record is refused.
 */
export function movePlanFinishStatus(
  db: Database,
  planId: string,
  status: FinishStatus,
  now: number,
  finishCheck?: FinishCheck,
): boolean {
  return tx(db, () => {
    const record = requirePlanFinish(db, planId);
    if (record.finish_status === status) return true;
    const from = FROM_STATUS[status];
    if (from.length === 0) return false;
    const errorJson =
      status === "failed"
        ? toJson({
            check: finishCheck?.check ?? "finish",
            owner: finishCheck?.owner ?? "owner",
            reason: finishCheck?.reason ?? null,
            at: now,
          })
        : null;
    const placeholders = from.map(() => "?").join(", ");
    const changed = db
      .query(
        `UPDATE plan_finish SET finish_status = ?, finish_error_json = ?, updated_at = ?
         WHERE plan_id = ? AND finish_status IN (${placeholders})`,
      )
      .run(status, errorJson, now, planId, ...from).changes;
    if (changed !== 1) return false;
    if (status !== "waiting") {
      // A retry reason and deadline describe waiting only; clear them as soon
      // as the finish moves to pending, merged or failed.
      db.query(
        "UPDATE plan_finish SET finish_waiting_reason = NULL, finish_next_retry_at = NULL WHERE plan_id = ?",
      ).run(planId);
    }
    db.query("UPDATE plans SET finish_status = ?, finish_error_json = ?, updated_at = ? WHERE id = ?").run(
      status,
      errorJson,
      now,
      planId,
    );
    return true;
  });
}
