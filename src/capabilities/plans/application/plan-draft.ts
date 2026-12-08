import {
  createDraftPlan,
  parseCompletion,
  parsePlanProposal,
  validateProposal,
  WORK_ONLY_RULE,
} from "#src/agent/planner.ts";
import { composePrompt } from "#src/agent/prompt.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import { createPlan, decide, submitPlan } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import {
  audit,
  createPlanningRequest,
  enqueueOutbox,
  setTaskStatus,
  updatePlanningRequest,
} from "#src/engine/domain.ts";
import type { PlanningRequestRow, SessionRow, TaskRow } from "#src/engine/rows.ts";
import { getCampaign, getSession, updateCampaign } from "#src/engine/store.ts";
import { ConductorError, hashString, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";

export type PlanDraftHost = PlanLifecycleHost;

/**
 * Asks the agent in an attached session to turn a goal into a plan. The reply
 * comes back as a normal turn event and is settled by the event handler, so a
 * restart never loses the request.
 */
export async function proposePlan(
  host: PlanDraftHost,
  input: {
    sessionId: string;
    goal: string;
    taskId?: string | null;
    campaignId?: string | null;
    author?: string;
  },
): Promise<{ requestId: string; promptHash: string }> {
  const session = getSession(host.db, input.sessionId);
  if (!session) throw new ConductorError("not_found", `session ${input.sessionId}`);
  if (!session.attached_at || session.detached_at) {
    throw new ConductorError("policy_denied", "session is not attached; accept the plan approval first");
  }
  const now = host.now;
  const requestId = ulid();
  createPlanningRequest(host.db, {
    id: requestId,
    sessionId: session.id,
    taskId: input.taskId,
    campaignId: input.campaignId,
    goal: input.goal,
    now,
  });
  const composed = composePrompt(
    {
      goal: input.goal,
      step: {
        key: "__planning",
        title: "Draft a plan",
        description:
          "Turn the goal into a small DAG of steps. Every step needs acceptance criteria (prefer a command that really runs) and the steps must be acyclic. Do not start the work yet.",
      },
      acceptance: [],
      constraints: [
        "Reply with exactly one fenced json block and nothing else that matters.",
        WORK_ONLY_RULE,
        'Shape: {"title": string, "goal": string, "steps": [{"key": string, "title": string, "description": string, "acceptance": [{"kind": "command", "command": string}], "dependsOn": string[]}]}',
      ],
      context: {},
      notDo: ["Do not edit files in this turn."],
      verification: {
        command: "(no command: your reply is the plan)",
        expected: "one fenced json block matching the shape",
      },
    },
    {
      tokenBudget: host.config.prompt.tokenBudget,
      secrets: [host.config.runtime.token].filter((s): s is string => !!s),
      // The planning goal must be visible: a delta prompt omits the Goal section.
      delta: false,
    },
  );
  try {
    await host.runtime.sendPrompt(session.runtime_session_id, composed.text, {
      idempotencyKey: requestId,
      metadata: { planningRequestId: requestId, title: "Plan: draft" },
    });
  } catch (error) {
    // A request whose prompt never went out must not block the campaign.
    updatePlanningRequest(
      host.db,
      requestId,
      { status: "failed", error: error instanceof Error ? error.message : String(error) },
      now,
    );
    throw error;
  }
  return { requestId, promptHash: hashString(composed.text) };
}

/**
 * Turns new tasks into planning requests. The plan is drafted by the agent in
 * the first attached session; the unique index on task_id makes a second
 * request for the same task impossible.
 */
export async function planNewTasks(host: PlanDraftHost, limit = 10): Promise<number> {
  if (!host.config.policy.autoPlanFromTasks) return 0;
  const session = rowOf<SessionRow>(
    host.db
      .query("SELECT * FROM sessions WHERE attached_at IS NOT NULL AND detached_at IS NULL ORDER BY created_at LIMIT 1")
      .get(),
  );
  if (!session) return 0;
  const tasks = rowsOf<TaskRow>(
    host.db
      .query(
        `SELECT t.* FROM tasks t
       WHERE t.status = 'new'
         AND NOT EXISTS (SELECT 1 FROM planning_requests p WHERE p.task_id = t.id)
       ORDER BY t.priority DESC, t.created_at LIMIT ?`,
      )
      .all(limit),
  );
  let started = 0;
  for (const task of tasks) {
    try {
      await proposePlan(host, {
        sessionId: session.id,
        taskId: task.id,
        goal: [task.title, task.body ?? "", task.url ? `Source: ${task.url}` : ""].filter(Boolean).join("\n\n"),
      });
      started++;
    } catch (error) {
      host.logger.warn("could not plan task", { taskId: task.id, error: String(error) });
    }
  }
  return started;
}

export function settlePlanningRequest(
  host: PlanDraftHost,
  request: PlanningRequestRow,
  payload: Record<string, unknown>,
  now: number,
): void {
  const summary = typeof payload["summary"] === "string" ? payload["summary"] : "";
  const campaign = request.campaign_id ? getCampaign(host.db, request.campaign_id) : null;

  // A campaign ends when the agent says the goal is complete.
  const completion = campaign ? parseCompletion(summary) : null;
  if (campaign && completion) {
    updatePlanningRequest(host.db, request.id, { status: "cancelled", error: completion.reason }, now);
    updateCampaign(host.db, campaign.id, { status: "done", stopReason: completion.reason }, now);
    audit(host.db, now, "system", "campaign.completed", "campaign", campaign.id, undefined, completion);
    return;
  }

  try {
    const proposal = parsePlanProposal(summary);
    validateProposal(proposal);
    const plan = createDraftPlan(host.db, (input) => createPlan(host, input), request.session_id, proposal);
    updatePlanningRequest(host.db, request.id, { status: "draft_created", planId: plan.id }, now);
    if (campaign) {
      host.db.query("UPDATE plans SET campaign_id = ?, updated_at = ? WHERE id = ?").run(campaign.id, now, plan.id);
      updateCampaign(host.db, campaign.id, { planCount: campaign.plan_count + 1, lastPlanId: plan.id }, now);
      if (host.config.policy.autoAcceptPlans) {
        const submitted = submitPlan(host, plan.id);
        if (submitted.approval) {
          decide(host, submitted.approval.id, "approved", "campaign").catch(() => {});
        }
      }
    }
    if (request.task_id) {
      setTaskStatus(host.db, request.task_id, "planned", now, plan.id);
      enqueueOutbox(host.db, {
        topic: "task.planned",
        payload: { taskId: request.task_id, planId: plan.id, requestId: request.id },
        dedupeKey: `task.planned:${request.task_id}`,
        now,
      });
    }
    audit(host.db, now, "system", "planning.draft_created", "planning_request", request.id, undefined, {
      planId: plan.id,
      campaignId: campaign?.id,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Keep enough of the reply to tell "empty summary" from "unparseable plan".
    const hint = summary
      ? ` (reply ${summary.length} chars, starts: ${summary.slice(0, 160).replace(/\s+/g, " ")})`
      : " (empty reply)";
    updatePlanningRequest(host.db, request.id, { status: "failed", error: `${message}${hint}` }, now);
    audit(host.db, now, "system", "planning.failed", "planning_request", request.id, undefined, {
      error: message,
      replyChars: summary.length,
    });
  }
}
