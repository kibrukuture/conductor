import type { Database } from "bun:sqlite";
import type { FinishStatus } from "#src/capabilities/plans/domain/plan.ts";
import { audit, transition } from "#src/engine/domain.ts";
import { getPlan } from "#src/engine/store.ts";
import { ConductorError, toJson } from "#src/shared/core.ts";

/** The allowed predecessors of each finish phase. Work is none. */
const FROM_STATUS: Record<FinishStatus, readonly FinishStatus[]> = {
  none: [],
  pending: ["none"],
  waiting: ["pending"],
  merged: ["pending", "waiting"],
  failed: ["none", "pending", "waiting"],
};

/** The failing check and the owner who must act when a finish fails. */
export interface FinishCheck {
  readonly check: string;
  readonly owner: string;
}

/**
 * Moves the engine-owned finish phase with a guarded update. Work is none, the
 * finish is pending or waiting, and only merged may become done. A failure
 * stores the check and owner and blocks the plan; it is never a silent retry.
 */
export function setPlanFinishStatus(
  db: Database,
  planId: string,
  status: FinishStatus,
  now: number,
  finishCheck?: FinishCheck,
): boolean {
  const plan = getPlan(db, planId);
  if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
  if (plan.finish_status === status) return true;
  const from = FROM_STATUS[status];
  if (from.length === 0) return false;
  const markList = from.map(() => "?").join(", ");
  const errorJson =
    status === "failed"
      ? toJson({
          check: finishCheck?.check ?? "finish",
          owner: finishCheck?.owner ?? "owner",
          at: now,
        })
      : null;
  const changed = db
    .query(
      `UPDATE plans SET finish_status = ?, finish_error_json = ?, updated_at = ?
       WHERE id = ? AND finish_status IN (${markList})`,
    )
    .run(status, errorJson, now, planId, ...from).changes;
  if (changed !== 1) return false;
  audit(
    db,
    now,
    "system",
    `plan.finish_${status}`,
    "plan",
    planId,
    { finishStatus: plan.finish_status },
    status === "failed"
      ? { finishStatus: status, check: finishCheck?.check, owner: finishCheck?.owner }
      : { finishStatus: status },
  );
  if (status === "failed") transition(db, "plans", planId, ["active", "paused"], "blocked", {}, now);
  return true;
}
