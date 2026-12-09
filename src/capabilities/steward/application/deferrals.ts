import type { Database } from "bun:sqlite";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import type { StewardDeferral } from "#src/capabilities/steward/application/view.ts";
import { ConductorError } from "#src/shared/core.ts";

/**
 * Defers one plan in the workspace. Deferral is an operator action, so it is
 * explicit and durable; the selectNext query skips the row and the plan stays
 * in the pool rather than being cancelled.
 */
export function deferStewardPlan(
  db: Database,
  workspaceId: string,
  planId: string,
  actor: string,
  reason: string,
  now: number,
): StewardDeferral {
  const plan = getPlan(db, planId);
  if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
  const session = getSession(db, plan.session_id);
  if (!session || session.workspace_id !== workspaceId) {
    throw new ConductorError("policy_denied", `plan ${planId} is not in this workspace`);
  }
  db.query(
    `INSERT INTO steward_deferrals (plan_id, workspace_id, deferred_by, reason, deferred_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(plan_id) DO UPDATE SET
       workspace_id = excluded.workspace_id,
       deferred_by = excluded.deferred_by,
       reason = excluded.reason,
       deferred_at = excluded.deferred_at,
       updated_at = excluded.updated_at`,
  ).run(planId, workspaceId, actor, reason, now, now, now);
  return { planId, workspaceId, deferredBy: actor, reason, deferredAt: now };
}

/** Removes a deferral. It is not an error to undefer a plan that is not deferred. */
export function undeferStewardPlan(db: Database, workspaceId: string, planId: string): boolean {
  return (
    db.query("DELETE FROM steward_deferrals WHERE plan_id = ? AND workspace_id = ?").run(planId, workspaceId)
      .changes === 1
  );
}
