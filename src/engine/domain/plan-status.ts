import type { Database } from "bun:sqlite";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/adapters/plan-repository.ts";
import type { PlanStatus } from "#src/capabilities/plans/domain/plan.ts";
import { transition } from "#src/engine/domain/audit.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export function evaluatePlan(
  db: Database,
  planId: string,
  now: number,
  options: { blockOnBlocked?: boolean } = {},
): PlanStatus {
  return tx(db, () => {
    const plan = getPlan(db, planId);
    if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
    const steps = getPlanSteps(db, planId);
    // Waiting on an unfinished dependency is queue state, not a failure; only
    // a real block (gate, dispatch refusal) may hold the whole plan back.
    const blocked = steps.filter((s) => s.status === "blocked" && s.stale_reason !== "dependency_stale");
    const driftList = steps.filter((s) => s.status === "unverified" || s.status === "stale");
    const unfinished = steps.filter((s) =>
      ["pending", "ready", "running", "verifying", "repairing"].includes(s.status),
    );
    if ((blocked.length > 0 || driftList.length > 0) && options.blockOnBlocked !== false) {
      // A done plan with an unverified or stale step is no longer done.
      transition(db, "plans", planId, ["active", "done"], "blocked", {}, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    // Drift-caused blocking is temporary; a failed final gate is not.
    if (plan.status === "blocked" && plan.final_check_status !== "failed" && unfinished.length > 0) {
      transition(db, "plans", planId, ["blocked"], "active", {}, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    // A plan with an unrun or failed final gate is not done, even when every step is.
    // Nor is it done before its branch has a recorded merge.
    const isGatePending = plan.final_check_status === "pending";
    const hasGateFailed = plan.final_check_status === "failed";
    // A real plan is done only after the engine finish recorded its merge.
    // A workspace outside a repository has no merge to wait for.
    const hasFinishMergeEvent = plan.base_commit === null || plan.finish_status === "merged";
    if (
      !isGatePending &&
      !hasGateFailed &&
      hasFinishMergeEvent &&
      unfinished.length === 0 &&
      blocked.length === 0 &&
      steps.every((s) => s.status === "done" || s.status === "cancelled") &&
      (plan.base_commit === null || hasMergeEvent(db, planId))
    ) {
      transition(db, "plans", planId, ["active", "blocked", "paused"], "done", { completed_at: now }, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    return plan.status;
  });
}

/** A done plan is proved only by the merge event finish records. */
export function hasMergeEvent(db: Database, planId: string): boolean {
  const mergeEvent = db
    .query(
      "SELECT id FROM truth_events WHERE event = 'plan.merged' AND json_extract(payload_json, '$.planId') = ? LIMIT 1",
    )
    .get(planId);
  return mergeEvent !== null;
}
