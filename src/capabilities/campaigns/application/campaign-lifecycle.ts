import type { CampaignRow, CampaignStatus } from "#src/capabilities/campaigns/domain/campaign.ts";
import { type PlanLifecycleHost, proposePlan } from "#src/capabilities/plans/index.ts";
import { audit } from "#src/engine/domain.ts";
import type { PlanRow } from "#src/engine/rows.ts";
import {
  activeCampaignForSession,
  createCampaign,
  getPlanSteps,
  getSession,
  listCampaigns as listCampaignsRow,
  updateCampaign,
} from "#src/engine/store.ts";
import { ConductorError, mustExist, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export function startCampaign(
  host: PlanLifecycleHost,
  input: {
    workspaceId: string;
    sessionId: string;
    goal: string;
    maxPlans?: number | undefined;
    durationMs?: number | undefined;
  },
): CampaignRow {
  const now = host.now;
  // BEGIN IMMEDIATE serializes the check with the insert across processes, and
  // the partial unique index is the backstop for any writer that skips this.
  return tx(host.db, () => {
    const owner = activeCampaignForSession(host.db, input.sessionId);
    if (owner) {
      throw new ConductorError("conflict", `session ${input.sessionId} already has an active campaign ${owner.id}`, {
        ownerCampaignId: owner.id,
        sessionId: input.sessionId,
      });
    }
    const campaign = createCampaign(host.db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      goal: input.goal,
      maxPlans: input.maxPlans ?? 12,
      deadlineAt: input.durationMs ? now + input.durationMs : null,
      now,
    });
    audit(host.db, now, "system", "campaign.started", "campaign", campaign.id, undefined, {
      goal: input.goal,
      maxPlans: campaign.max_plans,
      deadlineAt: campaign.deadline_at,
    });
    return campaign;
  });
}

/**
 * The loop that outlives one plan: when a campaign's last plan is finished it
 * plans the next batch from what is done, until the goal is met, the deadline
 * passes, or the plan budget is spent.
 */
export async function advanceCampaigns(host: PlanLifecycleHost): Promise<number> {
  const now = host.now;
  let advanced = 0;
  for (const campaign of listCampaignsRow(host.db, "active")) {
    if (campaign.deadline_at !== null && now >= campaign.deadline_at) {
      updateCampaign(host.db, campaign.id, { status: "exhausted", stopReason: "deadline reached" }, now);
      continue;
    }
    if (campaign.plan_count >= campaign.max_plans) {
      updateCampaign(host.db, campaign.id, { status: "exhausted", stopReason: "plan budget spent" }, now);
      continue;
    }
    const pending = host.db
      .query("SELECT id FROM planning_requests WHERE campaign_id = ? AND status = 'pending' LIMIT 1")
      .get(campaign.id);
    if (pending) continue;
    // A planner that keeps failing must not spin forever.
    const failed = mustExist(
      rowOf<{ n: number }>(
        host.db
          .query("SELECT COUNT(*) AS n FROM planning_requests WHERE campaign_id = ? AND status = 'failed'")
          .get(campaign.id),
      ),
      "row",
    );
    if (failed.n >= 3) {
      updateCampaign(host.db, campaign.id, { status: "exhausted", stopReason: "planning failed 3 times" }, now);
      continue;
    }
    // Do not plan into a busy chat: the prompt would be refused and the batch
    // would be wasted.
    const planningSession = getSession(host.db, campaign.session_id);
    if (planningSession) {
      try {
        if ((await host.runtime.getSession(planningSession.runtime_session_id)).status === "busy") continue;
      } catch {
        // Unreadable runtime: try anyway, proposePlan records a failure.
      }
    }
    // The campaign proposes; the Steward admits. Any open plan (draft, awaiting,
    // active or paused) belongs to the scheduler, so the campaign waits.
    const openPlan = rowOf<{ id: string }>(
      host.db
        .query(
          `SELECT id FROM plans WHERE campaign_id = ?
             AND status IN ('draft','awaiting_approval','active','paused')
           ORDER BY created_at DESC, id DESC LIMIT 1`,
        )
        .get(campaign.id),
    );
    if (openPlan) continue;
    await proposePlan(host, {
      sessionId: campaign.session_id,
      campaignId: campaign.id,
      goal: campaignGoalPrompt(host, campaign),
    });
    advanced++;
  }
  return advanced;
}

function campaignGoalPrompt(host: PlanLifecycleHost, campaign: CampaignRow): string {
  const plans = rowsOf<PlanRow>(
    host.db.query("SELECT * FROM plans WHERE campaign_id = ? ORDER BY created_at").all(campaign.id),
  );
  const completedSteps: string[] = [];
  const blockedSteps: string[] = [];
  for (const plan of plans) {
    for (const step of getPlanSteps(host.db, plan.id)) {
      if (step.status === "done") completedSteps.push(`${step.title} (${plan.title})`);
      if (step.status === "blocked") blockedSteps.push(`${step.key}: ${step.title} (${plan.title})`);
    }
  }
  const lastFailure = rowOf<{ error: string | null }>(
    host.db
      .query(
        "SELECT error FROM planning_requests WHERE campaign_id = ? AND status = 'failed' ORDER BY created_at DESC LIMIT 1",
      )
      .get(campaign.id),
  );
  return [
    `Campaign goal: ${campaign.goal}`,
    "",
    completedSteps.length
      ? `Already completedSteps:\n${completedSteps.map((c) => `- ${c}`).join("\n")}`
      : "Nothing is completed yet.",
    "",
    ...(blockedSteps.length
      ? [
          `Blocked and unresolved:\n${blockedSteps.map((b) => `- ${b}`).join("\n")}`,
          "Each blocked step is still broken. Include a repair step for it, or say explicitly why it is dropped.",
          "",
        ]
      : []),
    ...(lastFailure?.error
      ? [
          `The previous proposal was rejected: ${lastFailure.error}`,
          "Fix exactly that and reply again with one fenced json block.",
          "",
        ]
      : []),
    `This is batch ${campaign.plan_count + 1} of at most ${campaign.max_plans}. Propose the next batch of at most 4 steps that makes real progress.`,
    'If the goal is fully met, reply instead with a fenced json block: {"complete": true, "reason": "<why>"}.',
  ].join("\n");
}

export function stopCampaign(host: PlanLifecycleHost, campaignId: string, reason = "stopped by user"): CampaignRow {
  return updateCampaign(host.db, campaignId, { status: "cancelled", stopReason: reason }, host.now);
}

export function listCampaigns(host: PlanLifecycleHost, status?: CampaignStatus): CampaignRow[] {
  return listCampaignsRow(host.db, status);
}
