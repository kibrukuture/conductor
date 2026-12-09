import type { Database } from "bun:sqlite";
import { listActiveClaims, listEdges } from "#src/capabilities/plans/application/graph/graph-store.ts";
import type { PlanClaim, PlanEdge } from "#src/capabilities/plans/domain/plan-graph.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";

export interface FrontierDraft {
  readonly planId: string;
  readonly cohort: string | null;
  readonly graphPriority: number;
  readonly isolation: string;
  readonly surfaces: readonly string[];
  readonly depth: number;
  readonly createdAt: number;
}

export interface FrontierInput {
  readonly campaignId: string;
  readonly drafts: readonly FrontierDraft[];
  readonly mergedPlanIds: readonly string[];
  readonly finishGaps: readonly string[];
  readonly blockedPlanIds: readonly string[];
  readonly activeClaims: readonly PlanClaim[];
  readonly edges: readonly PlanEdge[];
}

interface FrontierDraftRow {
  readonly id: string;
  readonly cohort: string | null;
  readonly graph_priority: number;
  readonly isolation: string;
  readonly surfaces_json: string;
  readonly created_at: number;
}

function depthOf(
  planId: string,
  edges: readonly PlanEdge[],
  depthByPlan = new Map<string, number>(),
  visitingPlanIds = new Set<string>(),
): number {
  const knownDepth = depthByPlan.get(planId);
  if (knownDepth !== undefined) return knownDepth;
  if (visitingPlanIds.has(planId)) return 0;
  visitingPlanIds.add(planId);
  const dependencyIds = edges.filter((edge) => edge.fromPlanId === planId).map((edge) => edge.toPlanId);
  const depth =
    dependencyIds.length === 0
      ? 0
      : 1 + Math.max(...dependencyIds.map((dependency) => depthOf(dependency, edges, depthByPlan, visitingPlanIds)));
  visitingPlanIds.delete(planId);
  depthByPlan.set(planId, depth);
  return depth;
}

/**
 * Reads the rows the frontier needs. Readiness is not decided here: the caller
 * gets the drafts, the merged predecessors, the active claims and the edges,
 * each in a deterministic order.
 */
export function frontierInput(db: Database, campaignId: string): FrontierInput {
  const edges = listEdges(db, campaignId).filter((edge) => edge.kind === "depends_on");
  const drafts = rowsOf<FrontierDraftRow>(
    db
      .query(
        `SELECT id, cohort, graph_priority, isolation, surfaces_json, created_at
         FROM plans WHERE campaign_id = ? AND status = 'draft'
         ORDER BY graph_priority DESC, created_at ASC, id ASC`,
      )
      .all(campaignId),
  ).map((draft) => ({
    planId: draft.id,
    cohort: draft.cohort,
    graphPriority: draft.graph_priority,
    isolation: draft.isolation,
    surfaces: parseJson<string[]>(draft.surfaces_json, []),
    depth: depthOf(draft.id, edges),
    createdAt: draft.created_at,
  }));

  const mergedPlanIds = rowsOf<{ id: string }>(
    db
      .query(
        `SELECT p.id AS id FROM plans p
         WHERE p.campaign_id = ?
           AND EXISTS (SELECT 1 FROM truth_events e
                       WHERE e.event = 'plan.merged'
                         AND json_extract(e.payload_json, '$.planId') = p.id)
         ORDER BY p.created_at ASC, p.id ASC`,
      )
      .all(campaignId),
  ).map((plan) => plan.id);

  const finishGaps = rowsOf<{ id: string }>(
    db
      .query(
        `SELECT p.id AS id FROM plans p
         WHERE p.campaign_id = ? AND p.status = 'done'
           AND NOT EXISTS (SELECT 1 FROM truth_events e
                           WHERE e.event = 'plan.merged'
                             AND json_extract(e.payload_json, '$.planId') = p.id)
         ORDER BY p.created_at ASC, p.id ASC`,
      )
      .all(campaignId),
  ).map((plan) => plan.id);

  const blockedPlanIds = rowsOf<{ id: string }>(
    db
      .query("SELECT id FROM plans WHERE campaign_id = ? AND status = 'blocked' ORDER BY created_at ASC, id ASC")
      .all(campaignId),
  ).map((plan) => plan.id);

  return {
    campaignId,
    drafts,
    mergedPlanIds,
    finishGaps,
    blockedPlanIds,
    activeClaims: listActiveClaims(db, campaignId),
    edges,
  };
}
