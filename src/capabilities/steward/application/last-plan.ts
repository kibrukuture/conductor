import type { Database } from "bun:sqlite";

/** Clears the handed-off plan once it has landed or been abandoned. */
export function clearStewardLastPlan(db: Database, workspaceId: string, token: number, now: number): boolean {
  const changed = db
    .query("UPDATE steward_state SET last_plan_id = NULL, updated_at = ? WHERE workspace_id = ? AND fencing_token = ?")
    .run(now, workspaceId, token).changes;
  return changed === 1;
}
