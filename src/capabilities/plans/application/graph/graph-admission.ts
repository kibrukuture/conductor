import type { Database } from "bun:sqlite";
import {
  type ClaimReservation,
  type PlanClaimInput,
  reserveClaims,
} from "#src/capabilities/plans/application/graph/graph-store.ts";
import { ConductorError } from "#src/shared/core.ts";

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
