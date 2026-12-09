import type { StewardPlan, StewardView } from "#src/capabilities/steward/application/view.ts";

export type StewardSlotKind = "active" | "blocked" | "paused" | "awaiting_approval" | "done" | "cancelled" | "none";

/**
 * The one plan the Steward must observe before it selects a draft. An active
 * plan is work in progress. Blocked, paused and awaiting approval are waits. A
 * done or cancelled plan is only a slot when it is the plan the Steward handed
 * off, which is why lastPlanId exists: neither status is active.
 */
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

/**
 * Observes the single slot in the workspace snapshot. The snapshot is already
 * ordered by created_at then id, so the first plan of a status is the oldest.
 * More than one active plan is an anomaly: the oldest is kept and the flag is
 * set, so the loop can record multiple_active and refuse to hand off.
 */
export function observeStewardPlan(stewardSnapshot: StewardView, lastPlanId: string | null): StewardSlotState {
  const activePlans = stewardSnapshot.plans.filter((plan) => plan.status === "active");
  const hasMultipleActivePlans = activePlans.length > 1;
  const activePlan = activePlans[0];
  if (activePlan) return { kind: "active", plan: activePlan, hasMultipleActivePlans };

  const blockedPlan = stewardSnapshot.plans.find((plan) => plan.status === "blocked");
  if (blockedPlan) return { kind: "blocked", plan: blockedPlan, hasMultipleActivePlans: false };

  const pausedPlan = stewardSnapshot.plans.find((plan) => plan.status === "paused");
  if (pausedPlan) return { kind: "paused", plan: pausedPlan, hasMultipleActivePlans: false };

  const awaitingPlan = stewardSnapshot.plans.find((plan) => plan.status === "awaiting_approval");
  if (awaitingPlan) return { kind: "awaiting_approval", plan: awaitingPlan, hasMultipleActivePlans: false };

  const rememberedPlan = lastPlanId ? stewardSnapshot.plans.find((plan) => plan.id === lastPlanId) : undefined;
  if (rememberedPlan && (rememberedPlan.status === "done" || rememberedPlan.status === "cancelled")) {
    return { kind: rememberedPlan.status, plan: rememberedPlan, hasMultipleActivePlans: false };
  }

  return { kind: "none", plan: null, hasMultipleActivePlans: false };
}
