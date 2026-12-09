import type { FrontierDraft, FrontierInput } from "#src/capabilities/plans/application/graph/graph-frontier-input.ts";
import type { PlanEdge } from "#src/capabilities/plans/domain/plan-graph.ts";

function claimHolderBySurface(input: FrontierInput): Map<string, string> {
  const holderBySurface = new Map<string, string>();
  for (const claim of input.activeClaims) holderBySurface.set(claim.surface, claim.planId);
  return holderBySurface;
}

export interface ClaimConflict {
  readonly draft: FrontierDraft;
  readonly surface: string;
  readonly holderPlanId: string;
}

/** The drafts blocked by an active claim on one of their surfaces, with the holder. */
export function claimConflicts(input: FrontierInput): ClaimConflict[] {
  const holderBySurface = claimHolderBySurface(input);
  const conflicts: ClaimConflict[] = [];
  for (const draft of input.drafts) {
    for (const surface of draft.surfaces) {
      const holderPlanId = holderBySurface.get(surface);
      if (holderPlanId !== undefined && holderPlanId !== draft.planId) {
        conflicts.push({ draft, surface, holderPlanId });
      }
    }
  }
  return conflicts;
}

function hasBlockedAncestor(
  planId: string,
  edges: readonly PlanEdge[],
  blockedPlanIds: ReadonlySet<string>,
  visitingPlanIds: Set<string>,
): boolean {
  if (visitingPlanIds.has(planId)) return false;
  visitingPlanIds.add(planId);
  const dependencyIds = edges.filter((edge) => edge.fromPlanId === planId).map((edge) => edge.toPlanId);
  const isBlocked = dependencyIds.some(
    (dependency) =>
      blockedPlanIds.has(dependency) || hasBlockedAncestor(dependency, edges, blockedPlanIds, visitingPlanIds),
  );
  visitingPlanIds.delete(planId);
  return isBlocked;
}

/** The drafts whose every depends_on predecessor is merged and whose surfaces are free. */
export function readyDrafts(input: FrontierInput): FrontierDraft[] {
  const mergedPlanIds = new Set(input.mergedPlanIds);
  const blockedPlanIds = new Set(input.blockedPlanIds);
  const holderBySurface = claimHolderBySurface(input);
  return input.drafts
    .filter((draft) => {
      if (hasBlockedAncestor(draft.planId, input.edges, blockedPlanIds, new Set())) return false;
      const dependencyIds = input.edges
        .filter((edge) => edge.fromPlanId === draft.planId && edge.kind === "depends_on")
        .map((edge) => edge.toPlanId);
      if (!dependencyIds.every((planId) => mergedPlanIds.has(planId))) return false;
      return draft.surfaces.every((surface) => {
        const holderPlanId = holderBySurface.get(surface);
        return holderPlanId === undefined || holderPlanId === draft.planId;
      });
    })
    .sort(
      (left, right) =>
        right.graphPriority - left.graphPriority ||
        left.depth - right.depth ||
        left.createdAt - right.createdAt ||
        left.planId.localeCompare(right.planId),
    );
}
