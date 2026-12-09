import type { Database } from "bun:sqlite";
import { rows as rowsOf } from "#src/shared/core.ts";

/**
 * The plans a tick may finish: work settled, final check passed, a branch and
 * base, a finish that is not merged, and no recorded merge. A plan blocked by a
 * real step failure is not a candidate; a plan blocked by its own finish is.
 */
export function finishCandidates(db: Database): string[] {
  return rowsOf<{ id: string }>(
    db
      .query(
        `SELECT p.id FROM plans p
         WHERE p.status IN ('active', 'blocked')
           AND p.final_check_status = 'passed'
           AND p.finish_status IN ('none', 'pending', 'waiting', 'failed')
           AND p.branch IS NOT NULL
           AND p.base_commit IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM steps s WHERE s.plan_id = p.id AND s.plan_version = p.version
                           AND s.status NOT IN ('done','cancelled'))
           AND NOT EXISTS (SELECT 1 FROM truth_events e WHERE e.event = 'plan.merged'
                           AND json_extract(e.payload_json, '$.planId') = p.id)`,
      )
      .all(),
  ).map((entry) => entry.id);
}
