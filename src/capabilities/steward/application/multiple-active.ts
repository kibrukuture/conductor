import type { Database } from "bun:sqlite";
import type { StewardPlan } from "#src/capabilities/steward/application/view.ts";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

function surfacesOf(db: Database, planId: string): string[] {
  return rowsOf<{ surface: string }>(
    db
      .query(
        `SELECT surface FROM plan_claims WHERE plan_id = ? AND released_at IS NULL
         UNION
         SELECT s.value AS surface FROM plans p, json_each(p.surfaces_json) AS s WHERE p.id = ?`,
      )
      .all(planId, planId),
  ).map((entry) => entry.surface);
}

function campaignModeOf(db: Database, campaignId: string | null): string {
  if (!campaignId) return "serial";
  return rowOf<{ mode: string }>(db.query("SELECT mode FROM campaigns WHERE id = ?").get(campaignId))?.mode ?? "serial";
}

/**
 * The active plans the Steward must block. In a workspace of graph campaigns,
 * disjoint plans stay active and only a plan that shares a surface with an
 * older one is blocked. A serial active plan keeps the old all-but-oldest rule.
 * Plans arrive oldest first, so the oldest claim always wins.
 */
export function conflictingActivePlans(db: Database, activePlans: readonly StewardPlan[]): StewardPlan[] {
  if (activePlans.length < 2) return [];
  const isGraphWorkspace = activePlans.every((plan) => campaignModeOf(db, plan.campaignId) === "graph");
  if (!isGraphWorkspace) return activePlans.slice(1);
  const keptSurfaces: string[] = [];
  const conflictPlanList: StewardPlan[] = [];
  for (const plan of activePlans) {
    const surfaces = surfacesOf(db, plan.id);
    const hasOverlap = surfaces.some((surface) => keptSurfaces.includes(surface));
    if (hasOverlap) conflictPlanList.push(plan);
    else keptSurfaces.push(...surfaces);
  }
  return conflictPlanList;
}
