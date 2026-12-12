import type { Database } from "bun:sqlite";
import type { StewardView } from "#src/capabilities/steward/application/view.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { checkedRows, idRowSchema } from "#src/shared/schema.ts";

export type StewardSelectionResult =
  | { readonly planId: string }
  | { readonly reason: "empty" | "waiting" | "refused"; readonly detail: string };

/**
 * The next eligible draft in the workspace: a draft, an attached session, not
 * deferred, and inside a repository only when it has a base commit. The order
 * is the explicit priority number, then chronological, then id. It never uses
 * updated_at or rowid.
 */
export function selectNext(db: Database, stewardSnapshot: StewardView): StewardSelectionResult {
  const workspaceId = stewardSnapshot.workspace.id;
  const baseScope = isRepoWorkspace(stewardSnapshot.workspace.rootPath) ? "p.base_commit IS NOT NULL" : "1 = 1";
  const selectionRow = checkedRows(
    idRowSchema,
    db
      .query(
        `SELECT p.id
         FROM plans p
         JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ?
           AND p.status = 'draft'
           AND s.attached_at IS NOT NULL
           AND s.detached_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM steward_deferrals d WHERE d.plan_id = p.id)
           AND (${baseScope})
         ORDER BY p.priority ASC, p.created_at ASC, p.id ASC
         LIMIT 1`,
      )
      .all(workspaceId),
  )[0];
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
