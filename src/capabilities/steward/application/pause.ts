import type { Database } from "bun:sqlite";

/** Writes the operator pause flag without needing the lease. */
export function setStewardPaused(db: Database, workspaceId: string, isPaused: boolean, now: number): boolean {
  const changed = db
    .query(
      `INSERT INTO steward_state (workspace_id, paused, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         paused = excluded.paused,
         consecutive_failures = CASE WHEN excluded.paused = 0 THEN 0 ELSE consecutive_failures END,
         updated_at = excluded.updated_at`,
    )
    .run(workspaceId, isPaused ? 1 : 0, now).changes;
  return changed >= 1;
}
