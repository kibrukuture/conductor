import type { Database } from "bun:sqlite";
import { findClaimConflict } from "#src/capabilities/plans/application/graph/graph-claim-check.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
import { preflightDispatch, recordDispatchBlocked } from "#src/capabilities/runs/index.ts";
import { otherActivePlanId } from "#src/engine/domain/plan-status.ts";
import { getPlanSteps } from "#src/engine/store.ts";
import { ConductorError } from "#src/shared/core.ts";

export function preflightPlan(host: PlanLifecycleHost, planId: string): void {
  const first = getPlanSteps(host.db, planId)
    .filter((step) => step.status === "ready" || step.status === "repairing")
    .sort((left, right) => right.priority - left.priority || left.created_at - right.created_at)[0];
  if (!first) return;
  const decision = preflightDispatch(
    {
      db: host.db,
      config: host.config,
      now: host.now,
      runtime: host.runtime,
      ...(host.ownerId === undefined ? {} : { ownerId: host.ownerId }),
      ...(host.workspaceRoot === undefined ? {} : { workspaceRoot: host.workspaceRoot }),
      killed: host.isKilled?.() ?? false,
    },
    first,
  );
  if (!decision.ok) recordDispatchBlocked(host.db, planId, decision, host.now, "plan.dispatch_blocked");
}

/** Refuses only when another plan holds an active claim on one of this plan's surfaces. */
export function assertNoOverlappingClaim(db: Database, planId: string): void {
  const conflict = findClaimConflict(db, planId);
  if (!conflict) return;
  throw new ConductorError(
    "conflict",
    `plan ${planId} overlaps plan ${conflict.holderPlanId} on ${conflict.surface}`,
    conflict,
  );
}

/**
 * The admission gate. With graphAdmission off, a workspace admits one active
 * plan at a time and the reason names the holder. With it on, only an
 * overlapping surface claim refuses. The flag is the only switch.
 */
export function assertPlanAdmission(db: Database, planId: string, isGraphAdmission: boolean): void {
  if (isGraphAdmission) {
    assertNoOverlappingClaim(db, planId);
    return;
  }
  const ownerPlanId = otherActivePlanId(db, planId);
  if (!ownerPlanId) return;
  throw new ConductorError(
    "conflict",
    `plan ${ownerPlanId} is already active in this workspace; finish, pause or cancel it before starting another`,
    { ownerPlanId },
  );
}
