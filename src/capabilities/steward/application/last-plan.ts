import type { Database } from "bun:sqlite";

/** Clears the handed-off plan once it has landed or been abandoned. */
export function clearStewardLastPlan(db: Database, workspaceId: string, token: number, now: number): boolean {
  const changed = db
    .query("UPDATE steward_state SET last_plan_id = NULL, updated_at = ? WHERE workspace_id = ? AND fencing_token = ?")
    .run(now, workspaceId, token).changes;
  return changed === 1;
}

/** Seeds the bootstrap plan the Steward is responsible for after a restart. */
export function setStewardLastPlan(
  db: Database,
  workspaceId: string,
  token: number,
  planId: string,
  now: number,
): boolean {
  const changed = db
    .query("UPDATE steward_state SET last_plan_id = ?, updated_at = ? WHERE workspace_id = ? AND fencing_token = ?")
    .run(planId, now, workspaceId, token).changes;
  return changed === 1;
}
