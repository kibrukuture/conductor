import type { Database } from "bun:sqlite";
import { frontierInput, readyDrafts } from "#src/capabilities/plans/index.ts";
import { rows as rowsOf } from "#src/shared/core.ts";

export interface GraphStatusQuota {
  readonly cohort: string;
  readonly used: number;
  readonly max: number;
}

export interface GraphDraftGroup {
  readonly cohort: string;
  readonly planIds: readonly string[];
}

export interface GraphStatus {
  readonly activePlanIds: readonly string[];
  readonly frontierPlanIds: readonly string[];
  readonly blockedPlanIds: readonly string[];
  readonly deferredPlanIds: readonly string[];
  readonly draftPlanIds: readonly string[];
  readonly drafts: { readonly total: number; readonly groups: readonly GraphDraftGroup[] };
  readonly claims: readonly { planId: string; surface: string }[];
  readonly quotas: {
    readonly workspace: { used: number; max: number };
    readonly cohorts: readonly GraphStatusQuota[];
  };
}

export interface SeatQuotaLimits {
  readonly maxActiveSeats: number;
  readonly cohortQuota: number;
}

const LIVE_RUN_STATES = ["queued", "running", "uncertain"] as const;

function planIds(db: Database, workspaceId: string, status: string): string[] {
  return rowsOf<{ id: string }>(
    db
      .query(
        `SELECT p.id AS id FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.status = ? ORDER BY p.created_at ASC, p.id ASC`,
      )
      .all(workspaceId, status),
  ).map((plan) => plan.id);
}

function frontierIds(db: Database, workspaceId: string): string[] {
  const campaigns = rowsOf<{ id: string }>(
    db
      .query("SELECT id FROM campaigns WHERE workspace_id = ? AND mode = 'graph' ORDER BY started_at, id")
      .all(workspaceId),
  );
  const frontierPlanIdList: string[] = [];
  for (const campaign of campaigns) {
    frontierPlanIdList.push(...readyDrafts(frontierInput(db, campaign.id)).map((draft) => draft.planId));
  }
  return frontierPlanIdList;
}

function liveSeatsByCohort(db: Database, workspaceId: string): { cohort: string; used: number }[] {
  return rowsOf<{ cohort: string; used: number }>(
    db
      .query(
        `SELECT s.cohort AS cohort, COUNT(*) AS used
         FROM seats s JOIN sessions ss ON ss.id = s.session_id
         WHERE ss.workspace_id = ? AND s.released_at IS NULL AND s.status IN ('launching','active')
           AND EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.session_id AND r.status IN (?, ?, ?))
         GROUP BY s.cohort ORDER BY s.cohort`,
      )
      .all(workspaceId, ...LIVE_RUN_STATES),
  );
}

/** The graph counts every status surface renders, from the same tables. */
export function graphStatus(db: Database, workspaceId: string, limits: SeatQuotaLimits): GraphStatus {
  const seats = liveSeatsByCohort(db, workspaceId);
  const draftRows = rowsOf<{ id: string; cohort: string | null }>(
    db
      .query(
        `SELECT p.id AS id, p.cohort AS cohort FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.status = 'draft'
         ORDER BY COALESCE(p.cohort, 'default') ASC, p.created_at ASC, p.id ASC`,
      )
      .all(workspaceId),
  );
  const groupsByCohort = new Map<string, string[]>();
  for (const draft of draftRows) {
    const cohort = draft.cohort ?? "default";
    const group = groupsByCohort.get(cohort) ?? [];
    group.push(draft.id);
    groupsByCohort.set(cohort, group);
  }
  return {
    activePlanIds: planIds(db, workspaceId, "active"),
    frontierPlanIds: frontierIds(db, workspaceId),
    blockedPlanIds: planIds(db, workspaceId, "blocked"),
    deferredPlanIds: rowsOf<{ plan_id: string }>(
      db
        .query("SELECT plan_id FROM steward_deferrals WHERE workspace_id = ? ORDER BY deferred_at ASC, plan_id ASC")
        .all(workspaceId),
    ).map((row) => row.plan_id),
    draftPlanIds: draftRows.map((draft) => draft.id),
    drafts: {
      total: draftRows.length,
      groups: [...groupsByCohort.entries()].map(([cohort, planIds]) => ({ cohort, planIds })),
    },
    claims: rowsOf<{ plan_id: string; surface: string }>(
      db
        .query(
          `SELECT c.plan_id AS plan_id, c.surface AS surface FROM plan_claims c
           JOIN plans p ON p.id = c.plan_id JOIN sessions s ON s.id = p.session_id
           WHERE s.workspace_id = ? AND c.released_at IS NULL
           ORDER BY c.surface ASC, c.plan_id ASC`,
        )
        .all(workspaceId),
    ).map((claim) => ({ planId: claim.plan_id, surface: claim.surface })),
    quotas: {
      workspace: { used: seats.reduce((total, seat) => total + seat.used, 0), max: limits.maxActiveSeats },
      cohorts: seats.map((seat) => ({ cohort: seat.cohort, used: seat.used, max: limits.cohortQuota })),
    },
  };
}
