import {
  createDraftPlan,
  parseCompletion,
  parsePlanProposal,
  validateProposal,
  WORK_ONLY_RULE,
} from "#src/agent/planner.ts";
import { composePrompt } from "#src/agent/prompt.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import { createPlan } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import {
  audit,
  createPlanningRequest,
  enqueueOutbox,
  getPlanningRequest,
  setTaskStatus,
  updatePlanningRequest,
} from "#src/engine/domain.ts";
import type { PlanningRequestRow, SessionRow, TaskRow } from "#src/engine/rows.ts";
import { getCampaign, getSession, updateCampaign } from "#src/engine/store.ts";
import { ConductorError, hashString, mustExist, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export type PlanDraftHost = PlanLifecycleHost;

/**
 * Asks the agent in an attached session to turn a goal into a plan. The reply
 * comes back as a normal turn event and is settled by the event handler, so a
 * restart never loses the request.
 */
function composePlanningPrompt(host: PlanDraftHost, goal: string): string {
  return composePrompt(
    {
      goal,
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
      secrets: [host.config.runtime.token].filter((secret): secret is string => !!secret),
      // The planning goal must be visible: a delta prompt omits the Goal section.
      delta: false,
    },
  ).text;
}

async function sendPlanningPrompt(host: PlanDraftHost, request: PlanningRequestRow): Promise<void> {
  const session = getSession(host.db, request.session_id);
  if (!session) throw new ConductorError("not_found", `session ${request.session_id}`);
  if (!session.attached_at || session.detached_at) {
    throw new ConductorError("policy_denied", "session is not attached; accept the plan approval first");
  }
  const prompt = composePlanningPrompt(host, request.goal);
  try {
    await host.runtime.sendPrompt(session.runtime_session_id, prompt, {
      idempotencyKey: request.id,
      metadata: { planningRequestId: request.id, title: "Plan: draft" },
    });
  } catch (error) {
    updatePlanningRequest(
      host.db,
      request.id,
      { status: "failed", error: error instanceof Error ? error.message : String(error) },
      host.now,
    );
    throw error;
  }
}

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
  const request = mustExist(getPlanningRequest(host.db, requestId), "row");
  await sendPlanningPrompt(host, request);
  return { requestId, promptHash: hashString(composePlanningPrompt(host, input.goal)) };
}

export interface PlanningRetryResult {
  readonly requestId: string;
  readonly replayed: boolean;
}

/**
 * A failed planning request is retried through the product: the failed row is
 * closed with the new request id, a fresh request is created in the same
 * session and goal, and the prompt is sent again. The guarded update makes a
 * second retry return the first retry instead of sending twice.
 */
export async function retryPlanningRequest(
  host: PlanDraftHost,
  input: { requestId: string; actor: string; reason: string },
): Promise<PlanningRetryResult> {
  if (!input.actor.trim()) throw new ConductorError("invalid_input", "a retry needs an actor");
  if (!input.reason.trim()) throw new ConductorError("invalid_input", "a retry needs a reason");
  const failed = mustExist(getPlanningRequest(host.db, input.requestId), "row");
  if (failed.retry_request_id) return { requestId: failed.retry_request_id, replayed: true };
  if (failed.status !== "failed") {
    throw new ConductorError("conflict", `planning request ${failed.id} is ${failed.status}; retry needs failed`);
  }
  const retryId = ulid(host.now);
  tx(host.db, () => {
    const changed = host.db
      .query(
        `UPDATE planning_requests SET status = 'cancelled', retry_request_id = ?, updated_at = ?
         WHERE id = ? AND status = 'failed' AND retry_request_id IS NULL`,
      )
      .run(retryId, host.now, failed.id).changes;
    if (changed !== 1) throw new ConductorError("conflict", `planning request ${failed.id} changed while retrying`);
    createPlanningRequest(host.db, {
      id: retryId,
      sessionId: failed.session_id,
      taskId: failed.task_id,
      campaignId: failed.campaign_id,
      goal: failed.goal,
      now: host.now,
    });
    audit(
      host.db,
      host.now,
      input.actor,
      "planning.retried",
      "planning_request",
      failed.id,
      { status: "failed" },
      {
        retryRequestId: retryId,
        reason: input.reason,
      },
    );
  });
  const retry = mustExist(getPlanningRequest(host.db, retryId), "row");
  await sendPlanningPrompt(host, retry);
  return { requestId: retryId, replayed: false };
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
      // The campaign proposes; the Steward admits. The draft stays a draft and
      // plan_count moves when the plan is submitted, never when it is drafted.
      host.db.query("UPDATE plans SET campaign_id = ?, updated_at = ? WHERE id = ?").run(campaign.id, now, plan.id);
      updateCampaign(host.db, campaign.id, { lastPlanId: plan.id }, now);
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
