import type { Database } from "bun:sqlite";
import { z } from "zod";
import { recordFinishDetails, requirePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import {
  classifyFinishFailure,
  type FinishFailure,
  type FinishGateDetail,
  type FinishPullRequestPort,
  finishRetryDelayMs,
} from "#src/capabilities/truth/domain/finish.ts";
import { audit } from "#src/engine/domain/audit.ts";
import { setPlanFinishStatus } from "#src/engine/domain/plan-status.ts";
import { checkedRow, countRowSchema, jsonOr } from "#src/shared/schema.ts";

const finishHeadSchema = z.object({ headSha: z.string().nullish() });

export interface FinishRefusal {
  readonly merged: false;
  readonly kind: FinishFailure;
  readonly reason: string;
}

function finishAttempts(db: Database, planId: string): number {
  return (
    (checkedRow(countRowSchema, db.query("SELECT attempts AS n FROM plan_finish WHERE plan_id = ?").get(planId))?.n ??
      0) + 1
  );
}

function finishHead(record: { finish_pr_json: string | null }): string | null {
  return jsonOr(finishHeadSchema, record.finish_pr_json, {}).headSha ?? null;
}

export function blockFinish(
  db: Database,
  planId: string,
  now: number,
  kind: FinishFailure,
  check: string,
  reason: string,
): FinishRefusal {
  const record = requirePlanFinish(db, planId);
  setPlanFinishStatus(db, planId, "failed", now, { check, owner: "owner", reason });
  recordFinishDetails(
    db,
    planId,
    { failureKind: "permanent", attempts: finishAttempts(db, planId), lastHead: finishHead(record), nextRetryAt: null },
    now,
  );
  audit(db, now, "system", "plan.finish_blocked", "plan", planId, undefined, { kind, check, reason });
  return { merged: false, kind, reason };
}

/**
 * A transient refusal returns to waiting with a visible next retry; it never
 * blocks the plan. A permanent refusal stores the check, owner and reason.
 */
export function failFinish(
  db: Database,
  planId: string,
  now: number,
  kind: FinishFailure,
  check: string,
  reason: string,
): FinishRefusal {
  if (classifyFinishFailure(kind, reason) === "permanent") {
    return blockFinish(db, planId, now, kind, check, reason);
  }
  const record = requirePlanFinish(db, planId);
  const nextRetryAt = now + finishRetryDelayMs(record.finish_started_at, now);
  if (!setPlanFinishStatus(db, planId, "waiting", now)) {
    return blockFinish(db, planId, now, kind, check, reason);
  }
  recordFinishDetails(
    db,
    planId,
    {
      waitingReason: reason,
      nextRetryAt,
      failureKind: "transient",
      attempts: finishAttempts(db, planId),
      lastHead: finishHead(record),
    },
    now,
  );
  audit(db, now, "system", "plan.finish_transient", "plan", planId, undefined, {
    kind,
    check,
    reason,
    nextRetryAt,
  });
  return { merged: false, kind, reason };
}

/** Reads the gate run URL and start time when the provider exposes them. */
export async function readGateDetail(port: FinishPullRequestPort, prNumber: number): Promise<FinishGateDetail | null> {
  if (!port.gateDetail) return null;
  return port.gateDetail(prNumber);
}

/**
 * The merge is on origin; the local base must follow, or step commits read as
 * unreachable on the next truth pass. A sync failure is a warning, never a bad
 * merge; the next plan still branches from origin/<base>.
 */
export function syncFinishBase(
  db: Database,
  repo: { syncBase?(base: string): void },
  planId: string,
  base: string,
  mergeCommit: string,
  now: number,
): void {
  try {
    repo.syncBase?.(base);
    audit(db, now, "system", "plan.base_synced", "plan", planId, undefined, { base, mergeCommit });
  } catch (error) {
    audit(db, now, "system", "plan.base_stale", "plan", planId, undefined, {
      base,
      mergeCommit,
      reason: String(error),
    });
  }
}
