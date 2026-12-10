import type { Database } from "bun:sqlite";
import {
  type FinishCheck,
  movePlanFinishStatus,
  requirePlanFinish,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/adapters/plan-repository.ts";
import { findClaimConflict } from "#src/capabilities/plans/application/graph/graph-claim-check.ts";
import type { FinishStatus, PlanStatus } from "#src/capabilities/plans/domain/plan.ts";
import { audit, transition } from "#src/engine/domain/audit.ts";
import { ConductorError, mustExist, parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export type { FinishCheck } from "#src/capabilities/plans/adapters/finish-record.ts";

/** True when the plan's workspace is inside a git work tree. */
function isRepositoryPlan(db: Database, planId: string): boolean {
  const workspace = rowOf<{ root_path: string }>(
    db
      .query(
        `SELECT w.root_path FROM plans p JOIN sessions s ON s.id = p.session_id
         JOIN workspaces w ON w.id = s.workspace_id WHERE p.id = ?`,
      )
      .get(planId),
  );
  if (!workspace) return false;
  const gitRun = Bun.spawnSync(["git", "-C", workspace.root_path, "rev-parse", "--is-inside-work-tree"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return gitRun.exitCode === 0 && gitRun.stdout.toString().trim() === "true";
}

interface PlanFamilyRow {
  readonly id: string;
  readonly parent_plan_id: string | null;
  readonly status: string;
}

function isPlanOnPath(parentMap: ReadonlyMap<string, string | null>, ancestorId: string, planId: string): boolean {
  let currentPlan = parentMap.get(planId) ?? null;
  while (currentPlan) {
    if (currentPlan === ancestorId) return true;
    currentPlan = parentMap.get(currentPlan) ?? null;
  }
  return false;
}

/**
 * A graph campaign is claim-aware: another plan blocks only when it holds one of
 * this plan's surfaces. A serial campaign keeps the old one-active rule.
 */
function hasOtherActivePlan(db: Database, planId: string): boolean {
  const planRow = rowOf<{ workspace_id: string; mode: string | null }>(
    db
      .query(
        `SELECT s.workspace_id AS workspace_id, c.mode AS mode
         FROM plans p JOIN sessions s ON s.id = p.session_id
         LEFT JOIN campaigns c ON c.id = p.campaign_id
         WHERE p.id = ?`,
      )
      .get(planId),
  );
  if (!planRow) return false;
  if (planRow.mode === "graph") return findClaimConflict(db, planId) !== null;
  return otherActivePlanId(db, planId) !== null;
}

/**
 * The serial rule, ignoring the campaign mode: the id of another active plan in
 * the workspace, or null. With graphAdmission off this is the admission gate.
 */
export function otherActivePlanId(db: Database, planId: string): string | null {
  const planRow = rowOf<{ workspace_id: string }>(
    db
      .query("SELECT s.workspace_id AS workspace_id FROM plans p JOIN sessions s ON s.id = p.session_id WHERE p.id = ?")
      .get(planId),
  );
  if (!planRow) return null;
  const planList = rowsOf<PlanFamilyRow>(
    db
      .query(
        `SELECT p.id, p.parent_plan_id, p.status FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ?`,
      )
      .all(planRow.workspace_id),
  );
  const parentMap = new Map(planList.map((plan) => [plan.id, plan.parent_plan_id]));
  return (
    planList.find(
      (plan) =>
        plan.status === "active" &&
        plan.id !== planId &&
        !isPlanOnPath(parentMap, plan.id, planId) &&
        !isPlanOnPath(parentMap, planId, plan.id),
    )?.id ?? null
  );
}

export function evaluatePlan(
  db: Database,
  planId: string,
  now: number,
  options: { blockOnBlocked?: boolean } = {},
): PlanStatus {
  return tx(db, () => {
    const plan = getPlan(db, planId);
    if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
    const steps = getPlanSteps(db, planId);
    // Waiting on an unfinished dependency is queue state, not a failure; only
    // a real block (gate, dispatch refusal) may hold the whole plan back.
    const blocked = steps.filter((s) => s.status === "blocked" && s.stale_reason !== "dependency_stale");
    const driftList = steps.filter((s) => s.status === "unverified" || s.status === "stale");
    const unfinished = steps.filter((s) =>
      ["pending", "ready", "running", "verifying", "repairing"].includes(s.status),
    );
    if ((blocked.length > 0 || driftList.length > 0) && options.blockOnBlocked !== false) {
      // A done plan with an unverified or stale step is no longer done.
      transition(db, "plans", planId, ["active", "done"], "blocked", {}, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    // Drift-caused blocking is temporary; a failed final gate is not. A plan
    // whose surfaces are free reopens, even while a disjoint plan is active.
    if (
      plan.status === "blocked" &&
      plan.final_check_status !== "failed" &&
      unfinished.length > 0 &&
      !hasOtherActivePlan(db, planId)
    ) {
      transition(db, "plans", planId, ["blocked"], "active", {}, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    // A plan in a repository with no base has no branch and no merge to prove.
    // Outside a repository the no-base exception is explicit and remains.
    if (
      plan.parent_plan_id === null &&
      plan.base_commit === null &&
      plan.final_check_status !== "pending" &&
      plan.final_check_status !== "failed" &&
      steps.length > 0 &&
      steps.every((step) => step.status === "done" || step.status === "cancelled") &&
      isRepositoryPlan(db, planId)
    ) {
      setPlanFinishStatus(db, planId, "failed", now, {
        check: "no_base_commit",
        owner: "owner",
        reason: "the plan is in a repository but recorded no base commit",
      });
      // A plan that was already done under the old base-NULL exemption is
      // moved to blocked. The final check is marked failed so the old
      // evaluator cannot reopen it before the new rule is deployed.
      db.query(
        "UPDATE plans SET final_check_status = 'failed', updated_at = ? WHERE id = ? AND final_check_status IN ('none','passed')",
      ).run(now, planId);
      transition(db, "plans", planId, ["active", "done", "paused"], "blocked", {}, now);
      audit(db, now, "system", "plan.no_base_blocked", "plan", planId, undefined, {
        check: "no_base_commit",
      });
      return mustExist(getPlan(db, planId), "row").status;
    }
    // A plan with an unrun or failed final gate is not done, even when every step is.
    // Nor is it done before its branch has a recorded merge.
    const isGatePending = plan.final_check_status === "pending";
    const hasGateFailed = plan.final_check_status === "failed";
    // A real plan is done only after the engine finish recorded its merge.
    // A workspace outside a repository has no merge to wait for.
    const hasFinishMergeEvent = plan.base_commit === null || plan.finish_status === "merged";
    if (
      !isGatePending &&
      !hasGateFailed &&
      hasFinishMergeEvent &&
      unfinished.length === 0 &&
      blocked.length === 0 &&
      steps.every((s) => s.status === "done" || s.status === "cancelled") &&
      (plan.base_commit === null || hasMergeEvent(db, planId))
    ) {
      transition(db, "plans", planId, ["active", "blocked", "paused"], "done", { completed_at: now }, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    return plan.status;
  });
}

/** A done plan is proved only by the merge event finish records. */
export function hasMergeEvent(db: Database, planId: string): boolean {
  const mergeEvent = db
    .query(
      "SELECT id FROM truth_events WHERE event = 'plan.merged' AND json_extract(payload_json, '$.planId') = ? LIMIT 1",
    )
    .get(planId);
  return mergeEvent !== null;
}

export interface MergeFacts {
  readonly head: string;
  readonly mergeCommit: string;
  readonly prNumber: number;
  readonly url: string;
  readonly isNoChange: boolean;
}

/** A merge recorded by an earlier finish attempt, so a retry never duplicates it. */
export function readMergeEvent(db: Database, planId: string): MergeFacts | null {
  const event = rowOf<{ payload_json: string }>(
    db
      .query(
        "SELECT payload_json FROM truth_events WHERE event = 'plan.merged' AND json_extract(payload_json, '$.planId') = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(planId),
  );
  if (!event) return null;
  const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
  return {
    head: typeof payload["head"] === "string" ? payload["head"] : "",
    mergeCommit: typeof payload["mergeCommit"] === "string" ? payload["mergeCommit"] : "",
    prNumber: typeof payload["pr"] === "number" ? payload["pr"] : 0,
    url: typeof payload["url"] === "string" ? payload["url"] : "",
    isNoChange: payload["isNoChange"] === true,
  };
}

/** The failing check and the owner who must act when a finish fails. */

/**
 * Moves the engine-owned finish phase with a guarded update in the record and
 * the plans compatibility columns. Work is none, the finish is pending or
 * waiting, and only merged may become done. A failure stores the check and
 * owner and blocks the plan; it is never a silent retry.
 */
export function setPlanFinishStatus(
  db: Database,
  planId: string,
  status: FinishStatus,
  now: number,
  finishCheck?: FinishCheck,
): boolean {
  return tx(db, () => {
    const record = requirePlanFinish(db, planId);
    if (record.finish_status === status) {
      // The record is the authority; heal a drifted compatibility column.
      db.query("UPDATE plans SET finish_status = ?, finish_error_json = ?, updated_at = ? WHERE id = ?").run(
        status,
        record.finish_error_json,
        now,
        planId,
      );
      return true;
    }
    if (!movePlanFinishStatus(db, planId, status, now, finishCheck)) return false;
    audit(
      db,
      now,
      "system",
      `plan.finish_${status}`,
      "plan",
      planId,
      { finishStatus: record.finish_status },
      status === "failed"
        ? { finishStatus: status, check: finishCheck?.check, owner: finishCheck?.owner }
        : { finishStatus: status },
    );
    if (status === "failed") transition(db, "plans", planId, ["active", "paused"], "blocked", {}, now);
    return true;
  });
}
