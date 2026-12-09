import { admitPlan } from "#src/capabilities/plans/application/graph/graph-admission.ts";
import { readyDrafts } from "#src/capabilities/plans/application/graph/graph-frontier.ts";
import { frontierInput } from "#src/capabilities/plans/application/graph/graph-frontier-input.ts";
import { releaseClaims } from "#src/capabilities/plans/application/graph/graph-store.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
import { listCampaigns } from "#src/engine/store.ts";
import { ConductorError, hashString, isRecord, mustExist, row as rowOf } from "#src/shared/core.ts";

export interface AdmissionDeferral {
  readonly planId: string;
  readonly reason: string;
}

export interface GraphAdvance {
  readonly campaignId: string;
  readonly waveId: string;
  readonly admittedPlanIds: readonly string[];
  readonly deferrals: readonly AdmissionDeferral[];
}

/**
 * The active-plan ceiling for a workspace. The seat program replaces this with
 * the seat quota; until seats exist, the workspace concurrency cap is the one
 * limit that already bounds how many plans may run at once.
 */
export function activePlanQuota(host: PlanLifecycleHost): number {
  return Math.max(host.config.budgets.workspace?.maxConcurrent ?? host.config.daemon.maxConcurrent, 0);
}

function activePlanCount(host: PlanLifecycleHost, workspaceId: string): number {
  const row = mustExist(
    rowOf<{ n: number }>(
      host.db
        .query(
          `SELECT COUNT(*) AS n FROM plans p
           JOIN campaigns c ON c.id = p.campaign_id
           WHERE c.workspace_id = ? AND p.status IN ('active', 'paused')`,
        )
        .get(workspaceId),
    ),
    "row",
  );
  return row.n;
}

interface AdmissionFailure {
  readonly reason: string;
  readonly blocksCampaign: boolean;
}

/** The one-active gate names an owner; a failure with an owner stops this campaign. */
function failureOf(error: unknown): AdmissionFailure {
  if (!(error instanceof ConductorError)) return { reason: "internal", blocksCampaign: false };
  const owner = isRecord(error.details) && typeof error.details["ownerPlanId"] === "string";
  return { reason: error.code, blocksCampaign: owner };
}

/**
 * Releases the claims of every plan that merged. A plan that is done without a
 * merge is a finish gap: it keeps its claims.
 */
export function releaseMergedClaims(host: PlanLifecycleHost): number {
  const planIds = host.db
    .query(
      `SELECT DISTINCT p.id AS id FROM plans p
       JOIN plan_claims c ON c.plan_id = p.id AND c.released_at IS NULL
       WHERE EXISTS (SELECT 1 FROM truth_events e
                     WHERE e.event = 'plan.merged'
                       AND json_extract(e.payload_json, '$.planId') = p.id)
       ORDER BY p.id`,
    )
    .all()
    .map((entry) => mustExist(rowOf<{ id: string }>(entry), "row").id);
  let released = 0;
  for (const planId of planIds) released += releaseClaims(host.db, planId, host.now);
  return released;
}

/**
 * Admits the ready frontier of every active graph campaign. A campaign admits
 * at most its remaining plan budget and the workspace may hold at most its
 * active-plan quota. The wave id is derived from the ready set, so replaying
 * the same frontier is the same wave.
 */
export async function advancePlanGraph(host: PlanLifecycleHost): Promise<GraphAdvance[]> {
  releaseMergedClaims(host);
  const campaignAdvances: GraphAdvance[] = [];
  for (const campaign of listCampaigns(host.db, "active")) {
    if (campaign.mode !== "graph") continue;
    if (campaign.deadline_at !== null && host.now >= campaign.deadline_at) continue;

    const remainingBudget = campaign.max_plans - campaign.plan_count;
    if (remainingBudget <= 0) continue;

    const input = frontierInput(host.db, campaign.id);
    const ready = readyDrafts(input);
    if (ready.length === 0) continue;

    const capacity = Math.min(remainingBudget, activePlanQuota(host) - activePlanCount(host, campaign.workspace_id));
    if (capacity <= 0) continue;

    const waveId = `graph-${hashString(ready.map((draft) => draft.planId).join("|"))}`;
    const admittedPlanIdList: string[] = [];
    const deferrals: AdmissionDeferral[] = [];
    for (const draft of ready.slice(0, capacity)) {
      try {
        await admitPlan(host, {
          campaignId: campaign.id,
          planId: draft.planId,
          waveId,
          claims: draft.surfaces.map((surface) => ({ surface, kind: "path" as const })),
          now: host.now,
        });
        admittedPlanIdList.push(draft.planId);
      } catch (error) {
        const failure = failureOf(error);
        deferrals.push({ planId: draft.planId, reason: failure.reason });
        if (failure.blocksCampaign) break;
      }
    }
    campaignAdvances.push({ campaignId: campaign.id, waveId, admittedPlanIds: admittedPlanIdList, deferrals });
  }
  return campaignAdvances;
}
