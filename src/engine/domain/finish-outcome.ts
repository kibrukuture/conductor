import type { Database } from "bun:sqlite";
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

export interface FinishRefusal {
  readonly merged: false;
  readonly kind: FinishFailure;
  readonly reason: string;
}

export function blockFinish(
  db: Database,
  planId: string,
  now: number,
  kind: FinishFailure,
  check: string,
  reason: string,
): FinishRefusal {
  setPlanFinishStatus(db, planId, "failed", now, { check, owner: "owner", reason });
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
  recordFinishDetails(db, planId, { waitingReason: reason, nextRetryAt }, now);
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
