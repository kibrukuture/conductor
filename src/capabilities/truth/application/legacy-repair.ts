import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  canRebindFromTrailer,
  type RepairStepFacts,
  rebindStepFromTrailer,
} from "#src/capabilities/truth/application/repair.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const readUnboundDonePlansRowSchema = z.object({ plan_id: z.string(), root_path: z.string() });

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
  readonly archivedPlan?: boolean;
}

export interface LegacyRepairReport {
  readonly applied: boolean;
  readonly plans: number;
  readonly rebound: number;
  readonly archived: number;
  readonly archivedPlans: number;
  readonly results: readonly LegacyPlanResult[];
}

const legacyRowSchema = z.object({
  step_id: z.string(),
  plan_id: z.string(),
  key: z.string(),
  root_path: z.string(),
  branch: z.string().nullable(),
  plan_status: z.string(),
});

type LegacyRow = z.infer<typeof legacyRowSchema>;

function readLegacySteps(db: Database): LegacyRow[] {
  return checkedRows(
    legacyRowSchema,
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

/** A base commit is required only inside a repository. */
function isRepoRoot(rootPath: string): boolean {
  const gitRun = Bun.spawnSync(["git", "-C", rootPath, "rev-parse", "--is-inside-work-tree"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return gitRun.exitCode === 0 && gitRun.stdout.toString().trim() === "true";
}

interface UnboundDoneRow {
  readonly plan_id: string;
}

/**
 * A done plan in a repository with no base cannot ever satisfy the landed
 * predicate. The legacy path archives it instead of leaving it in the slot.
 */
function readUnboundDonePlans(db: Database): UnboundDoneRow[] {
  const planList = checkedRows(
    readUnboundDonePlansRowSchema,
    db
      .query(
        `SELECT p.id AS plan_id, w.root_path FROM plans p
         JOIN sessions s ON s.id = p.session_id
         JOIN workspaces w ON w.id = s.workspace_id
         WHERE p.status = 'done' AND p.base_commit IS NULL
         ORDER BY p.id`,
      )
      .all(),
  );
  return planList.filter((plan) => isRepoRoot(plan.root_path)).map((plan) => ({ plan_id: plan.plan_id }));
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
  let archivedPlanCount = 0;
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
  for (const unboundPlan of readUnboundDonePlans(db)) {
    if (!options.apply) {
      archivedPlanCount += 1;
      planList.push({ planId: unboundPlan.plan_id, status: "cancelled", rebound: 0, archived: 0, archivedPlan: true });
      continue;
    }
    const updatedCount = tx(db, () => {
      const updateCount = db
        .query(
          "UPDATE plans SET status = 'cancelled', completed_at = COALESCE(completed_at, ?), updated_at = ? WHERE id = ? AND status = 'done'",
        )
        .run(options.now, options.now, unboundPlan.plan_id).changes;
      if (updateCount !== 1) return false;
      appendTruthEvent(db, {
        stepId: null,
        runId: null,
        event: "plan.legacy_archived",
        commitSha: null,
        payload: {
          planId: unboundPlan.plan_id,
          status: "cancelled",
          rebound: 0,
          archived: 0,
          reason: "legacy_unbound",
          proof: "absent",
        },
        now: options.now,
      });
      return true;
    });
    if (!updatedCount) continue;
    archivedPlanCount += 1;
    planList.push({ planId: unboundPlan.plan_id, status: "cancelled", rebound: 0, archived: 0, archivedPlan: true });
  }

  return {
    applied: options.apply,
    plans: planList.length,
    rebound: totalReboundCount,
    archived: totalArchivedCount,
    archivedPlans: archivedPlanCount,
    results: planList,
  };
}
