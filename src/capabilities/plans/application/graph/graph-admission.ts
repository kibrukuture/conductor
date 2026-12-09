import type { Database } from "bun:sqlite";
import {
  type ClaimReservation,
  listActiveClaims,
  type PlanClaimInput,
  releaseClaims,
  reserveClaims,
} from "#src/capabilities/plans/application/graph/graph-store.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
import { approvePlan, submitPlan } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import type { PlanClaim } from "#src/capabilities/plans/domain/plan-graph.ts";
import type { ApprovalRow, PlanRow } from "#src/engine/rows.ts";
import { getPlan } from "#src/engine/store.ts";
import { ConductorError, mustExist, row as rowOf } from "#src/shared/core.ts";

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

export type AdmitPlanInput = AdmissionClaimInput & {
  readonly waveId: string;
};

export interface AdmitPlanResult {
  readonly plan: PlanRow;
  readonly approval: ApprovalRow | null;
  readonly reservation: ClaimReservation;
}

function hasAdmission(db: Database, planId: string, waveId: string): boolean {
  return (
    rowOf<{ plan_id: string }>(
      db.query("SELECT plan_id FROM plan_admissions WHERE plan_id = ? AND wave_id = ?").get(planId, waveId),
    ) !== null
  );
}

/** Records the admission once per plan and wave; a duplicate is a no-op. */
function recordAdmission(db: Database, planId: string, waveId: string, now: number): void {
  db.query(
    `INSERT INTO plan_admissions (plan_id, wave_id, admitted_at) VALUES (?, ?, ?)
     ON CONFLICT(plan_id, wave_id) DO NOTHING`,
  ).run(planId, waveId, now);
}

function heldClaims(db: Database, campaignId: string, planId: string): PlanClaim[] {
  return listActiveClaims(db, campaignId).filter((claim) => claim.planId === planId);
}

/** The replay of an admitted wave: no second activation and no second claim. */
function replayAdmission(host: PlanLifecycleHost, input: AdmitPlanInput): AdmitPlanResult {
  return {
    plan: mustExist(getPlan(host.db, input.planId), "row"),
    approval: null,
    reservation: { reserved: heldClaims(host.db, input.campaignId, input.planId), conflicts: [] },
  };
}

/**
 * Reserves the claims and admits the plan through the existing submit and
 * approve path. A replay of the same wave is a no-op: the plan is already
 * admitted, so it neither activates nor reserves a second claim.
 */
export async function admitPlan(host: PlanLifecycleHost, input: AdmitPlanInput): Promise<AdmitPlanResult> {
  if (hasAdmission(host.db, input.planId, input.waveId)) return replayAdmission(host, input);

  const plan = getPlan(host.db, input.planId);
  if (!plan) throw new ConductorError("not_found", `plan ${input.planId}`);
  if (plan.status === "awaiting_approval") {
    const reservation = reserveAdmissionClaims(host.db, input);
    try {
      await approvePlan(host, input.planId, "graph-admission", "graph admission");
      recordAdmission(host.db, input.planId, input.waveId, input.now);
      return { plan: mustExist(getPlan(host.db, input.planId), "row"), approval: null, reservation };
    } catch (error) {
      releaseClaims(host.db, input.planId, input.now);
      throw error;
    }
  }
  if (plan.status !== "draft") {
    if (plan.status !== "active" && plan.status !== "paused" && plan.status !== "done") {
      throw new ConductorError("conflict", `plan ${input.planId} is ${plan.status}, not admissible`);
    }
    recordAdmission(host.db, input.planId, input.waveId, input.now);
    return replayAdmission(host, input);
  }

  const reservation = reserveAdmissionClaims(host.db, input);
  try {
    const submitted = submitPlan(host, input.planId);
    if (submitted.approval) {
      await approvePlan(host, input.planId, "graph-admission", "graph admission");
    }
    recordAdmission(host.db, input.planId, input.waveId, input.now);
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
