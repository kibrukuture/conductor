import type { FrontierDraft, FrontierInput } from "#src/capabilities/plans/application/graph-frontier-input.ts";

/** The drafts whose every depends_on predecessor has a plan.merged event. */
export function readyDrafts(input: FrontierInput): FrontierDraft[] {
  const mergedPlanIds = new Set(input.mergedPlanIds);
  return input.drafts.filter((draft) => {
    const dependencyIds = input.edges
      .filter((edge) => edge.fromPlanId === draft.planId && edge.kind === "depends_on")
      .map((edge) => edge.toPlanId);
    return dependencyIds.every((planId) => mergedPlanIds.has(planId));
  });
}
