import type { Database } from "bun:sqlite";

/** Records the last observed step or run change for the plan holding the slot. */
export function setStewardProgressAt(
  db: Database,
  workspaceId: string,
  token: number,
  planId: string,
  at: number,
  now: number,
): boolean {
  const changed = db
    .query(
      `UPDATE steward_state
       SET last_progress_at = ?, last_progress_plan_id = ?, updated_at = ?
       WHERE workspace_id = ? AND fencing_token = ?`,
    )
    .run(at, planId, now, workspaceId, token).changes;
  return changed === 1;
}
