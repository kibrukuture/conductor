import type { Database } from "bun:sqlite";
import {
  canRebindFromTrailer,
  type RepairStepFacts,
  rebindStepFromTrailer,
} from "#src/capabilities/truth/application/repair.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

/**
 * The one-time legacy repair. A plan with no base, or one already cancelled or
 * paused, is not a normal plan and is not reactivated by the truth tick. Its
 * trailer commits are rebound; every other unverified step is cancelled as
 * legacy_unbound because the proof does not exist. The archive is not a repair.
 */

export interface LegacyRepairOptions {
  readonly apply: boolean;
  readonly now: number;
}

export interface LegacyPlanResult {
  readonly planId: string;
  readonly status: string;
  readonly rebound: number;
  readonly archived: number;
}

export interface LegacyRepairReport {
  readonly applied: boolean;
  readonly plans: number;
  readonly rebound: number;
  readonly archived: number;
  readonly results: readonly LegacyPlanResult[];
}

interface LegacyRow {
  readonly step_id: string;
  readonly plan_id: string;
  readonly key: string;
  readonly root_path: string;
  readonly branch: string | null;
  readonly plan_status: string;
}

function readLegacySteps(db: Database): LegacyRow[] {
  return rowsOf<LegacyRow>(
    db
      .query(
        `SELECT s.id AS step_id, s.plan_id, s.key, p.status AS plan_status, p.branch, w.root_path
         FROM steps s
         JOIN plans p ON p.id = s.plan_id AND p.version = s.plan_version
         JOIN sessions se ON se.id = p.session_id
         JOIN workspaces w ON w.id = se.workspace_id
         WHERE (s.status = 'unverified' OR (s.status = 'stale' AND s.stale_reason = 'protected_path_changed'))
           AND (p.base_commit IS NULL OR p.status IN ('cancelled','paused'))
         ORDER BY s.plan_id, s.created_at`,
      )
      .all(),
  );
}

function factsOf(legacyRow: LegacyRow): RepairStepFacts {
  return { stepId: legacyRow.step_id, key: legacyRow.key, rootPath: legacyRow.root_path, branch: legacyRow.branch };
}

function archiveStep(db: Database, legacyRow: LegacyRow, now: number): boolean {
  return tx(db, () => {
    const changed = db
      .query(
        "UPDATE steps SET status = 'cancelled', stale_reason = 'legacy_unbound', updated_at = ? WHERE id = ? AND status = 'unverified'",
      )
      .run(now, legacyRow.step_id).changes;
    if (changed !== 1) return false;
    appendTruthEvent(db, {
      stepId: legacyRow.step_id,
      runId: null,
      event: "step.legacy_unbound",
      commitSha: null,
      payload: {
        stepId: legacyRow.step_id,
        key: legacyRow.key,
        previous: "unverified",
        reason: "legacy_unbound",
        proof: "absent",
      },
      now,
    });
    return true;
  });
}

export function repairLegacyUnverified(db: Database, options: LegacyRepairOptions): LegacyRepairReport {
  const rows = readLegacySteps(db);
  const byPlan = new Map<string, LegacyRow[]>();
  for (const row of rows) {
    const list = byPlan.get(row.plan_id) ?? [];
    list.push(row);
    byPlan.set(row.plan_id, list);
  }
  let totalReboundCount = 0;
  let totalArchivedCount = 0;
  const planList: LegacyPlanResult[] = [];
  for (const [planId, planRows] of byPlan) {
    const planStatus = planRows[0]?.plan_status ?? "cancelled";
    if (!options.apply) {
      let reboundCount = 0;
      let archivedCount = 0;
      for (const row of planRows) {
        if (canRebindFromTrailer(db, factsOf(row))) reboundCount++;
        else archivedCount++;
      }
      totalReboundCount += reboundCount;
      totalArchivedCount += archivedCount;
      planList.push({
        planId,
        status: planStatus === "paused" ? "paused" : "cancelled",
        rebound: reboundCount,
        archived: archivedCount,
      });
      continue;
    }
    const counts = tx(db, () => {
      let reboundCount = 0;
      let archivedCount = 0;
      for (const row of planRows) {
        if (rebindStepFromTrailer(db, factsOf(row), options.now)) reboundCount++;
        else if (archiveStep(db, row, options.now)) archivedCount++;
      }
      const nextStatus = planStatus === "paused" ? "paused" : "cancelled";
      if (nextStatus === "cancelled") {
        db.query(
          "UPDATE plans SET status = 'cancelled', completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE id = ? AND status IN ('active','blocked')",
        ).run(options.now, options.now, planId);
      }
      appendTruthEvent(db, {
        stepId: null,
        runId: null,
        event: "plan.legacy_archived",
        commitSha: null,
        payload: {
          planId,
          status: nextStatus,
          rebound: reboundCount,
          archived: archivedCount,
          reason: "legacy_unbound",
        },
        now: options.now,
      });
      return { rebound: reboundCount, archived: archivedCount, status: nextStatus };
    });
    totalReboundCount += counts.rebound;
    totalArchivedCount += counts.archived;
    planList.push({ planId, status: counts.status, rebound: counts.rebound, archived: counts.archived });
  }
  return {
    applied: options.apply,
    plans: planList.length,
    rebound: totalReboundCount,
    archived: totalArchivedCount,
    results: planList,
  };
}
