import type { Database } from "bun:sqlite";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
import { preflightDispatch, recordDispatchBlocked } from "#src/capabilities/runs/index.ts";
import { getPlanSteps, getSession } from "#src/engine/store.ts";
import { ConductorError, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

export function preflightPlan(host: PlanLifecycleHost, planId: string): void {
  const first = getPlanSteps(host.db, planId)
    .filter((step) => step.status === "ready" || step.status === "repairing")
    .sort((left, right) => right.priority - left.priority || left.created_at - right.created_at)[0];
  if (!first) return;
  const decision = preflightDispatch(
    {
      db: host.db,
      config: host.config,
      now: host.now,
      runtime: host.runtime,
      ...(host.ownerId === undefined ? {} : { ownerId: host.ownerId }),
      ...(host.workspaceRoot === undefined ? {} : { workspaceRoot: host.workspaceRoot }),
      killed: host.isKilled?.() ?? false,
    },
    first,
  );
  if (!decision.ok) recordDispatchBlocked(host.db, planId, decision, host.now, "plan.dispatch_blocked");
}

interface PriorPlan {
  readonly id: string;
  readonly branch: string;
  readonly has_merged: number;
  readonly has_abandoned: number;
}

function branchIsMerged(root: string | undefined, branch: string): boolean {
  if (!root) return false;
  const exists = Bun.spawnSync(["git", "-C", root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (exists.exitCode !== 0) return false;
  const ancestorRun = Bun.spawnSync(["git", "-C", root, "merge-base", "--is-ancestor", branch, "master"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return ancestorRun.exitCode === 0;
}

/**
 * Nothing starts while a prior plan in the same workspace has an unmerged
 * branch and was not explicitly abandoned. A recorded merge, or a branch that
 * is already an ancestor of master, is the only pass.
 */
export function assertPriorPlansMerged(host: PlanLifecycleHost, planId: string, sessionId: string): void {
  const session = getSession(host.db, sessionId);
  if (!session) return;
  const priorPlans = rowsOf<PriorPlan>(
    host.db
      .query(
        `SELECT p.id, p.branch,
              EXISTS(SELECT 1 FROM truth_events e WHERE e.event = 'plan.merged'
                     AND json_extract(e.payload_json, '$.planId') = p.id) AS has_merged,
              EXISTS(SELECT 1 FROM truth_events e WHERE e.event = 'plan.abandoned'
                     AND json_extract(e.payload_json, '$.planId') = p.id) AS has_abandoned
       FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.id != ? AND p.branch IS NOT NULL
           AND p.base_commit IS NOT NULL
           AND p.status IN ('active','blocked','paused','done')`,
      )
      .all(session.workspace_id, planId),
  );
  for (const priorPlan of priorPlans) {
    if (priorPlan.has_merged === 1 || priorPlan.has_abandoned === 1) continue;
    if (branchIsMerged(host.workspaceRoot, priorPlan.branch)) continue;
    throw new ConductorError(
      "policy_denied",
      `plan ${priorPlan.id} has unmerged branch ${priorPlan.branch}; finish it or abandon it before starting another plan`,
    );
  }
}

/**
 * The workspace has one writer. A branch check is not enough because two plans
 * can have merged branches, so the active row itself is the owner. The racing
 * submit or resume is refused with the owner id instead of being forced.
 */
export function assertNoOtherActivePlan(db: Database, planId: string, sessionId: string): void {
  const session = getSession(db, sessionId);
  if (!session) return;
  const owner = rowOf<{ id: string }>(
    db
      .query(
        `SELECT p.id FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.status = 'active' AND p.id != ?
         ORDER BY p.created_at ASC, p.id ASC LIMIT 1`,
      )
      .get(session.workspace_id, planId),
  );
  if (!owner) return;
  throw new ConductorError(
    "policy_denied",
    `plan ${owner.id} is already active in this workspace; finish, pause or cancel it before starting another`,
    { ownerPlanId: owner.id, planId },
  );
}
