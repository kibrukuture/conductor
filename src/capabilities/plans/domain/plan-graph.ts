export type PlanEdgeKind = "depends_on" | "same_surface" | "supersedes";

export interface PlanEdge {
  readonly campaignId: string;
  readonly fromPlanId: string;
  readonly toPlanId: string;
  readonly kind: PlanEdgeKind;
  readonly createdAt: number;
}

export type PlanClaimKind = "path" | "migration" | "capability" | "test-helper";

export interface PlanClaim {
  readonly id: string;
  readonly planId: string;
  readonly campaignId: string;
  readonly surface: string;
  readonly kind: PlanClaimKind;
  readonly createdAt: number;
  readonly releasedAt: number | null;
}

export type AdmissionDecision =
  | { readonly kind: "admitted"; readonly planId: string; readonly waveId: string; readonly seatId: string }
  | {
      readonly kind: "waiting-on-dependency";
      readonly planId: string;
      readonly missingPlanIds: readonly string[];
    }
  | {
      readonly kind: "claim-conflict";
      readonly planId: string;
      readonly holderPlanId: string;
      readonly surface: string;
    }
  | { readonly kind: "no-seat"; readonly planId: string; readonly reason: string }
  | { readonly kind: "no-worktree"; readonly planId: string; readonly reason: string }
  | { readonly kind: "finish-gap"; readonly planId: string; readonly gapPlanIds: readonly string[] }
  | { readonly kind: "deferred"; readonly planId: string; readonly reason: string };
