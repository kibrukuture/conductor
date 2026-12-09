import type { Database } from "bun:sqlite";
import { alg, Graph } from "@dagrejs/graphlib";
import type { PlanClaim, PlanClaimKind, PlanEdge, PlanEdgeKind } from "#src/capabilities/plans/domain/plan-graph.ts";
import { ConductorError, isOneOf, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

const EDGE_KINDS = ["depends_on", "same_surface", "supersedes"] as const;

export interface PlanEdgeInput {
  readonly fromPlanId: string;
  readonly toPlanId: string;
  readonly kind: PlanEdgeKind;
}

export interface PlanGraphInput {
  readonly campaignId: string;
  readonly edges: readonly PlanEdgeInput[];
  readonly now: number;
}

interface PlanEdgeRow {
  readonly campaign_id: string;
  readonly from_plan_id: string;
  readonly to_plan_id: string;
  readonly kind: string;
  readonly created_at: number;
}

function toEdge(edgeRow: PlanEdgeRow): PlanEdge {
  if (!isOneOf(edgeRow.kind, EDGE_KINDS)) {
    throw new ConductorError("internal", `unknown edge kind ${edgeRow.kind}`);
  }
  return {
    campaignId: edgeRow.campaign_id,
    fromPlanId: edgeRow.from_plan_id,
    toPlanId: edgeRow.to_plan_id,
    kind: edgeRow.kind,
    createdAt: edgeRow.created_at,
  };
}

function insertEdges(db: Database, input: PlanGraphInput): number {
  const insertEdge = db.query(
    `INSERT INTO plan_edges (campaign_id, from_plan_id, to_plan_id, kind, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(from_plan_id, to_plan_id, kind) DO NOTHING`,
  );
  let inserted = 0;
  for (const edge of input.edges) {
    inserted += insertEdge.run(input.campaignId, edge.fromPlanId, edge.toPlanId, edge.kind, input.now).changes;
  }
  return inserted;
}

/** Inserts every edge in one transaction and returns the resulting graph. */
export function createGraph(db: Database, input: PlanGraphInput): PlanEdge[] {
  return tx(db, () => {
    insertEdges(db, input);
    return listEdges(db, input.campaignId);
  });
}

/** Adds edges idempotently; a duplicate key is a no-op. Returns the insert count. */
export function addEdges(db: Database, input: PlanGraphInput): number {
  return tx(db, () => insertEdges(db, input));
}

/** Lists one campaign's edges in a deterministic order. */
export function listEdges(db: Database, campaignId: string): PlanEdge[] {
  const rows = rowsOf<PlanEdgeRow>(
    db
      .query(
        `SELECT campaign_id, from_plan_id, to_plan_id, kind, created_at
         FROM plan_edges WHERE campaign_id = ?
         ORDER BY from_plan_id, to_plan_id, kind`,
      )
      .all(campaignId),
  );
  return rows.map(toEdge);
}

/** Deletes one campaign's edges. Returns the number deleted. */
export function deleteGraph(db: Database, campaignId: string): number {
  return tx(db, () => db.query("DELETE FROM plan_edges WHERE campaign_id = ?").run(campaignId).changes);
}

export interface PlanGraphValidationInput {
  readonly planIds: readonly string[];
  readonly edges: readonly PlanEdgeInput[];
}

export type PlanGraphProblemKind = "cycle" | "duplicate-plan" | "duplicate-edge" | "missing-plan" | "self-edge";

export interface PlanGraphProblem {
  readonly kind: PlanGraphProblemKind;
  readonly planIds: readonly string[];
  readonly detail: string;
}

export type PlanGraphValidation =
  | { readonly ok: true; readonly order: readonly string[] }
  | { readonly ok: false; readonly problems: readonly PlanGraphProblem[] };

const NODE_PREFIX = "n:";

function nodeId(planId: string): string {
  return `${NODE_PREFIX}${planId}`;
}

function planIdOf(node: string): string {
  return node.startsWith(NODE_PREFIX) ? node.slice(NODE_PREFIX.length) : node;
}

/** Validates a plan DAG and returns a deterministic topological order or every problem. */
export function validateGraph(input: PlanGraphValidationInput): PlanGraphValidation {
  const problems: PlanGraphProblem[] = [];
  const knownPlanIds = new Set<string>();
  for (const planId of input.planIds) {
    if (knownPlanIds.has(planId)) {
      problems.push({ kind: "duplicate-plan", planIds: [planId], detail: `duplicate plan ${planId}` });
    }
    knownPlanIds.add(planId);
  }

  const graph = new Graph({ directed: true });
  for (const planId of input.planIds) graph.setNode(nodeId(planId));
  const edgeKeys = new Set<string>();
  for (const edge of input.edges) {
    if (edge.fromPlanId === edge.toPlanId) {
      problems.push({ kind: "self-edge", planIds: [edge.fromPlanId], detail: `self edge on ${edge.fromPlanId}` });
      continue;
    }
    const missing = [edge.fromPlanId, edge.toPlanId].filter((planId) => !knownPlanIds.has(planId));
    if (missing.length > 0) {
      problems.push({ kind: "missing-plan", planIds: missing, detail: `missing plan ${missing.join(", ")}` });
      continue;
    }
    const key = `${edge.fromPlanId}->${edge.toPlanId}:${edge.kind}`;
    if (edgeKeys.has(key)) {
      problems.push({
        kind: "duplicate-edge",
        planIds: [edge.fromPlanId, edge.toPlanId],
        detail: `duplicate edge ${key}`,
      });
      continue;
    }
    edgeKeys.add(key);
    graph.setEdge(nodeId(edge.fromPlanId), nodeId(edge.toPlanId));
  }

  if (!alg.isAcyclic(graph)) {
    for (const cycle of alg.findCycles(graph)) {
      const planIds = cycle.map(planIdOf);
      problems.push({ kind: "cycle", planIds, detail: `cycle ${planIds.join(" -> ")}` });
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, order: alg.topsort(graph).map(planIdOf) };
}

export interface PlanClaimInput {
  readonly surface: string;
  readonly kind: PlanClaimKind;
}

export interface ClaimReservationInput {
  readonly campaignId: string;
  readonly planId: string;
  readonly claims: readonly PlanClaimInput[];
  readonly now: number;
}

export interface ClaimConflict {
  readonly planId: string;
  readonly surface: string;
  readonly kind: PlanClaimKind;
  readonly holderPlanId: string;
}

export interface ClaimReservation {
  readonly reserved: readonly PlanClaim[];
  readonly conflicts: readonly ClaimConflict[];
}

/** Reserves a plan's surfaces. A surface with another active holder is a conflict. */
export function reserveClaims(db: Database, input: ClaimReservationInput): ClaimReservation {
  return tx(db, () => {
    const reservedClaims: PlanClaim[] = [];
    const claimConflicts: ClaimConflict[] = [];
    for (const claim of input.claims) {
      const holderClaim = rowOf<{ plan_id: string }>(
        db.query("SELECT plan_id FROM plan_claims WHERE surface = ? AND released_at IS NULL").get(claim.surface),
      );
      if (holderClaim) {
        if (holderClaim.plan_id !== input.planId) {
          claimConflicts.push({
            planId: input.planId,
            surface: claim.surface,
            kind: claim.kind,
            holderPlanId: holderClaim.plan_id,
          });
        }
        continue;
      }
      // The key is per plan, surface and kind, so a plan that re-admits after a
      // release must replace its own released row instead of colliding with it.
      db.query(
        "DELETE FROM plan_claims WHERE plan_id = ? AND surface = ? AND kind = ? AND released_at IS NOT NULL",
      ).run(input.planId, claim.surface, claim.kind);
      const claimId = ulid();
      const inserted = db
        .query(
          `INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at)
           SELECT ?, ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM plan_claims WHERE surface = ? AND released_at IS NULL)`,
        )
        .run(claimId, input.planId, input.campaignId, claim.surface, claim.kind, input.now, claim.surface).changes;
      if (inserted === 1) {
        reservedClaims.push({
          id: claimId,
          planId: input.planId,
          campaignId: input.campaignId,
          surface: claim.surface,
          kind: claim.kind,
          createdAt: input.now,
          releasedAt: null,
        });
      } else {
        const activeClaim = rowOf<{ plan_id: string }>(
          db.query("SELECT plan_id FROM plan_claims WHERE surface = ? AND released_at IS NULL").get(claim.surface),
        );
        if (activeClaim && activeClaim.plan_id !== input.planId) {
          claimConflicts.push({
            planId: input.planId,
            surface: claim.surface,
            kind: claim.kind,
            holderPlanId: activeClaim.plan_id,
          });
        }
      }
    }
    return { reserved: reservedClaims, conflicts: claimConflicts };
  });
}

/** Releases every active claim a plan holds. Returns the number released. */
export function releaseClaims(db: Database, planId: string, now: number): number {
  return tx(
    db,
    () =>
      db.query("UPDATE plan_claims SET released_at = ? WHERE plan_id = ? AND released_at IS NULL").run(now, planId)
        .changes,
  );
}

const CLAIM_KINDS = ["path", "migration", "capability", "test-helper"] as const;

interface PlanClaimRow {
  readonly id: string;
  readonly plan_id: string;
  readonly campaign_id: string;
  readonly surface: string;
  readonly kind: string;
  readonly created_at: number;
  readonly released_at: number | null;
}

function toClaim(claimRow: PlanClaimRow): PlanClaim {
  if (!isOneOf(claimRow.kind, CLAIM_KINDS)) {
    throw new ConductorError("internal", `unknown claim kind ${claimRow.kind}`);
  }
  return {
    id: claimRow.id,
    planId: claimRow.plan_id,
    campaignId: claimRow.campaign_id,
    surface: claimRow.surface,
    kind: claimRow.kind,
    createdAt: claimRow.created_at,
    releasedAt: claimRow.released_at,
  };
}

/** Lists one campaign's active claims in a deterministic order. */
export function listActiveClaims(db: Database, campaignId: string): PlanClaim[] {
  const rows = rowsOf<PlanClaimRow>(
    db
      .query(
        `SELECT id, plan_id, campaign_id, surface, kind, created_at, released_at
         FROM plan_claims WHERE campaign_id = ? AND released_at IS NULL
         ORDER BY surface, plan_id`,
      )
      .all(campaignId),
  );
  return rows.map(toClaim);
}
