import type { Database } from "bun:sqlite";
import { row as rowOf } from "#src/shared/core.ts";

export interface PlanClaimConflict {
  readonly planId: string;
  readonly surface: string;
  readonly holderPlanId: string;
}

/**
 * The first active claim held by another plan on any of this plan's surfaces.
 * A plan with no surfaces has nothing to overlap.
 */
export function findClaimConflict(db: Database, planId: string): PlanClaimConflict | null {
  const row = rowOf<{ surface: string; holder_plan_id: string }>(
    db
      .query(
        `SELECT c.surface AS surface, c.plan_id AS holder_plan_id
         FROM plan_claims c
         WHERE c.released_at IS NULL AND c.plan_id != ?
           AND EXISTS (
             SELECT 1 FROM plans p, json_each(p.surfaces_json) AS s
             WHERE p.id = ? AND s.value = c.surface
           )
         ORDER BY c.surface ASC, c.plan_id ASC
         LIMIT 1`,
      )
      .get(planId, planId),
  );
  return row === null ? null : { planId, surface: row.surface, holderPlanId: row.holder_plan_id };
}
