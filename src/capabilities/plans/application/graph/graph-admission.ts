import type { Database } from "bun:sqlite";
import {
  type ClaimReservation,
  type PlanClaimInput,
  releaseClaims,
  reserveClaims,
} from "#src/capabilities/plans/application/graph/graph-store.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
import { approvePlan, submitPlan } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import type { ApprovalRow, PlanRow } from "#src/engine/rows.ts";
import { getPlan } from "#src/engine/store.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";

export interface AdmissionClaimInput {
  readonly campaignId: string;
  readonly planId: string;
  readonly claims: readonly PlanClaimInput[];
  readonly now: number;
}

/** Reserves the plan's claims before activation; a conflict refuses the admission. */
export function reserveAdmissionClaims(db: Database, input: AdmissionClaimInput): ClaimReservation {
  const reservation = reserveClaims(db, input);
  if (reservation.conflicts.length > 0) {
    throw new ConductorError("conflict", `plan ${input.planId} cannot admit; a surface is held`, reservation.conflicts);
  }
  return reservation;
}

export type AdmitPlanInput = AdmissionClaimInput;

export interface AdmitPlanResult {
  readonly plan: PlanRow;
  readonly approval: ApprovalRow | null;
  readonly reservation: ClaimReservation;
}

/**
 * Reserves the claims and admits the plan through the existing submit and
 * approve path. A failed submit or approval releases the claims again.
 */
export async function admitPlan(host: PlanLifecycleHost, input: AdmitPlanInput): Promise<AdmitPlanResult> {
  const reservation = reserveAdmissionClaims(host.db, input);
  try {
    const submitted = submitPlan(host, input.planId);
    if (submitted.approval) {
      await approvePlan(host, input.planId, "graph-admission", "graph admission");
    }
    return {
      plan: mustExist(getPlan(host.db, input.planId), "row"),
      approval: submitted.approval,
      reservation,
    };
  } catch (error) {
    releaseClaims(host.db, input.planId, input.now);
    throw error;
  }
}
