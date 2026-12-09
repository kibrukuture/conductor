import type { Database } from "bun:sqlite";
import type { StewardView } from "#src/capabilities/steward/application/view.ts";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

/**
 * The v1 selection is either one draft or an explicit reason. `waiting` and
 * `refused` are reserved for the graph and capacity policies; this chronological
 * policy returns `empty` when no eligible draft exists.
 */
export type StewardSelectionResult =
  | { readonly planId: string }
  | { readonly reason: "empty" | "waiting" | "refused"; readonly detail: string };

/**
 * The oldest eligible draft in the workspace. A plan is eligible only when it
 * is a draft, its session is attached, it is not deferred, and it belongs to the
 * campaign scope. When an active campaign exists, the scope is its oldest
 * eligible campaign; otherwise the scope is campaign-less drafts. The order is
 * chronological with an id tie-break, never updated_at, title, priority or rowid.
 */
export function selectNext(db: Database, stewardSnapshot: StewardView): StewardSelectionResult {
  const workspaceId = stewardSnapshot.workspace.id;
  const baseScope = isRepoWorkspace(stewardSnapshot.workspace.rootPath) ? "p.base_commit IS NOT NULL" : "1 = 1";
  const campaignId = oldestCampaignId(db, workspaceId, stewardSnapshot.now);
  const campaignScope = campaignId
    ? `p.campaign_id = ? AND EXISTS (
         SELECT 1 FROM campaigns c
         WHERE c.id = p.campaign_id
           AND c.status = 'active'
           AND (c.deadline_at IS NULL OR c.deadline_at > ?)
           AND c.plan_count < c.max_plans
       )`
    : "p.campaign_id IS NULL";

  const poolQuery = `
    SELECT p.id
    FROM plans p
    JOIN sessions s ON s.id = p.session_id
    WHERE s.workspace_id = ?
      AND p.status = 'draft'
      AND s.attached_at IS NOT NULL
      AND s.detached_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM steward_deferrals d WHERE d.plan_id = p.id)
      AND (${baseScope})
      AND (${campaignScope})
    ORDER BY p.created_at ASC, p.id ASC
    LIMIT 1`;

  const poolRows = campaignId
    ? rowsOf<{ id: string }>(db.query(poolQuery).all(workspaceId, campaignId, stewardSnapshot.now))
    : rowsOf<{ id: string }>(db.query(poolQuery).all(workspaceId));
  const selectionRow = poolRows[0];
  if (!selectionRow) return { reason: "empty", detail: "no eligible draft" };
  return { planId: selectionRow.id };
}

/** A base commit is required only inside a repository; elsewhere it is absent by design. */
function isRepoWorkspace(rootPath: string): boolean {
  const gitRun = Bun.spawnSync(["git", "-C", rootPath, "rev-parse", "--is-inside-work-tree"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return gitRun.exitCode === 0 && gitRun.stdout.toString().trim() === "true";
}

/**
 * The oldest campaign that can admit work and actually has one eligible draft.
 * An older campaign with an empty pool must not starve a newer one that has a
 * draft; when no campaign is ready, the caller falls back to campaign-less work.
 */
function oldestCampaignId(db: Database, workspaceId: string, now: number): string | null {
  const campaignRow = rowOf<{ id: string }>(
    db
      .query(
        `SELECT c.id FROM campaigns c
         WHERE c.workspace_id = ?
           AND c.status = 'active'
           AND (c.deadline_at IS NULL OR c.deadline_at > ?)
           AND c.plan_count < c.max_plans
           AND EXISTS (
             SELECT 1 FROM plans p JOIN sessions s ON s.id = p.session_id
             WHERE p.campaign_id = c.id
               AND p.status = 'draft'
               AND s.attached_at IS NOT NULL
               AND s.detached_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM steward_deferrals d WHERE d.plan_id = p.id)
           )
         ORDER BY c.started_at ASC, c.id ASC
         LIMIT 1`,
      )
      .get(workspaceId, now),
  );
  return campaignRow?.id ?? null;
}
