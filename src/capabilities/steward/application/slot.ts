import type { StewardPlan, StewardView } from "#src/capabilities/steward/application/view.ts";

export type StewardSlotKind = "active" | "blocked" | "paused" | "awaiting_approval" | "done" | "cancelled" | "none";

export type StewardSlotState =
  | {
      readonly kind: "none";
      readonly plan: null;
      readonly hasMultipleActivePlans: boolean;
    }
  | {
      readonly kind: Exclude<StewardSlotKind, "none">;
      readonly plan: StewardPlan;
      readonly hasMultipleActivePlans: boolean;
    };

function kindOf(status: string): Exclude<StewardSlotKind, "none"> | null {
  switch (status) {
    case "active":
    case "blocked":
    case "paused":
    case "awaiting_approval":
    case "done":
    case "cancelled":
      return status;
    default:
      return null;
  }
}

/**
 * Active plans that compete for the workspace. A delegated child runs inside
 * its parent's slot, so a parent and its active child are one unit, not two
 * active plans.
 */
export function competingStewardPlans(stewardSnapshot: StewardView): StewardPlan[] {
  const activePlans = stewardSnapshot.plans.filter((plan) => plan.status === "active");
  const activePlanIds = new Set(activePlans.map((plan) => plan.id));
  return activePlans.filter((plan) => plan.parentPlanId === null || !activePlanIds.has(plan.parentPlanId));
}

/**
 * Observes the one plan the Steward is responsible for. The handed-off plan
 * comes first, whatever its status. Without one, only the oldest active plan is
 * a slot; an unrelated blocked, paused or awaiting plan is not the Steward's
 * work and cannot stall the pool.
 */
export function observeStewardPlan(stewardSnapshot: StewardView, lastPlanId: string | null): StewardSlotState {
  const competingPlans = competingStewardPlans(stewardSnapshot);
  const hasMultipleActivePlans = competingPlans.length > 1;

  const rememberedPlan = lastPlanId ? stewardSnapshot.plans.find((plan) => plan.id === lastPlanId) : undefined;
  if (rememberedPlan) {
    const kind = kindOf(rememberedPlan.status);
    if (kind) {
      return {
        kind,
        plan: rememberedPlan,
        hasMultipleActivePlans: kind === "active" ? hasMultipleActivePlans : false,
      };
    }
  }

  const activePlan = competingPlans[0];
  if (activePlan) return { kind: "active", plan: activePlan, hasMultipleActivePlans };

  return { kind: "none", plan: null, hasMultipleActivePlans: false };
}
