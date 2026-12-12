import { z } from "zod";
import { createDraftPlan, parsePlanProposal, validateProposal, WORK_ONLY_RULE } from "#src/agent/planner.ts";
import { composePrompt } from "#src/agent/prompt.ts";
import { renderCodeRules } from "#src/capabilities/enforcement/index.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import { createPlan } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import { listTaskFiles } from "#src/engine/domain/task-files.ts";
import { taskRowSchema } from "#src/engine/domain/types.ts";
import {
  audit,
  createPlanningRequest,
  enqueueOutbox,
  getPlanningRequest,
  setTaskStatus,
  updatePlanningRequest,
} from "#src/engine/domain.ts";
import type { PlanningRequestRow } from "#src/engine/rows.ts";
import { sessionRowSchema } from "#src/engine/rows.ts";
import { getSession } from "#src/engine/store.ts";
import { ConductorError, hashString, mustExist, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const previousRejectionRowSchema = z.object({ error: z.string().nullable() });

export type PlanDraftHost = PlanLifecycleHost;

/**
 * Asks the agent in an attached session to turn a goal into a plan. The reply
 * comes back as a normal turn event and is settled by the event handler, so a
 * restart never loses the request.
 */
function composePlanningPrompt(host: PlanDraftHost, goal: string, rejection: string | null = null): string {
  return composePrompt(
    {
      goal,
      step: {
        key: "__planning",
        title: "Draft a plan",
        description:
          "Turn the goal into a small DAG of steps. Every step needs acceptance criteria (prefer a command that really runs, such as `bun test test/name.test.ts`; a script of package.json is refused) and the steps must be acyclic. Do not start the work yet.",
      },
      acceptance: [],
      constraints: [
        "Reply with exactly one fenced json block and nothing else that matters.",
        WORK_ONLY_RULE,
        "Use as few steps as the work needs; a small thing is one step. Every step leaves a part of the result that works. Never plan a step that only checks tools, makes folders, starts a server or tests what an earlier step already proved.",
        "Every path is relative to the project folder you are in. It exists already, and nothing outside it can be written.",
        "Every step must be possible under the code rules below. Acceptance proves what the program does by running it, never that a certain text or type declaration is in a file.",
        'Shape: {"title": string, "goal": string, "steps": [{"key": string, "title": string, "description": string, "acceptance": [{"kind": "command", "command": string}], "dependsOn": string[]}]}',
      ],
      context: {},
      notDo: ["Do not edit files in this turn."],
      codeRules: renderCodeRules(),
      ...(rejection
        ? {
            previousAttempt: {
              summary: `Your last plan was not accepted: ${rejection}`,
              exitCode: null,
              outputTail: "",
            },
          }
        : {}),
      verification: {
        command: "(no command: your reply is the plan)",
        expected: "one fenced json block matching the shape",
      },
    },
    {
      tokenBudget: host.config.prompt.tokenBudget,
      // The planning goal must be visible: a delta prompt omits the Goal section.
      delta: false,
    },
  ).text;
}

/** Why the request this one retries failed, when the agent had been asked. */
export function previousRejection(host: Pick<PlanDraftHost, "db">, requestId: string): string | null {
  const previous = checkedRow(
    previousRejectionRowSchema,
    host.db
      .query("SELECT error FROM planning_requests WHERE retry_request_id = ? AND run_id IS NOT NULL")
      .get(requestId),
  );
  return previous?.error ?? null;
}

export async function sendPlanningPrompt(
  host: PlanDraftHost,
  request: PlanningRequestRow,
  prompt = composePlanningPrompt(host, request.goal, previousRejection(host, request.id)),
): Promise<void> {
  const session = getSession(host.db, request.session_id);
  if (!session) throw new ConductorError("not_found", `session ${request.session_id}`);
  if (session.attached_at === null || session.detached_at !== null) {
    throw new ConductorError("policy_denied", "session is not attached; accept the plan approval first");
  }
  try {
    const runHandle = await host.runtime.sendPrompt(session.runtime_session_id, prompt, {
      idempotencyKey: request.id,
      files: request.task_id ? listTaskFiles(host.db, request.task_id).map((file) => file.path) : [],
      metadata: { planningRequestId: request.id, title: "Plan: draft" },
    });
    // A recorded run means the agent was asked and a reply is expected.
    updatePlanningRequest(host.db, request.id, { runId: runHandle.runtimeRunId }, host.now());
  } catch (error) {
    updatePlanningRequest(
      host.db,
      request.id,
      { status: "failed", error: error instanceof Error ? error.message : String(error) },
      host.now(),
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
    author?: string;
  },
): Promise<{ requestId: string; promptHash: string }> {
  const session = getSession(host.db, input.sessionId);
  if (!session) throw new ConductorError("not_found", `session ${input.sessionId}`);
  if (session.attached_at === null || session.detached_at !== null) {
    throw new ConductorError("policy_denied", "session is not attached; accept the plan approval first");
  }
  const now = host.now();
  const requestId = ulid();
  createPlanningRequest(host.db, {
    id: requestId,
    sessionId: session.id,
    taskId: input.taskId,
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
  if (failed.step_id)
    throw new ConductorError("conflict", `request ${failed.id} judges a step; it is asked again by itself`);
  if (failed.status !== "failed") {
    throw new ConductorError("conflict", `planning request ${failed.id} is ${failed.status}; retry needs failed`);
  }
  const retryId = replacePlanningRequest(host, failed, { ...input, sessionId: failed.session_id });
  const retry = mustExist(getPlanningRequest(host.db, retryId), "row");
  await sendPlanningPrompt(host, retry);
  return { requestId: retryId, replayed: false };
}

/**
 * Closes a request that ended without a plan and opens its replacement. The
 * task moves to the replacement, because a task has one request at a time.
 */
export function replacePlanningRequest(
  host: PlanDraftHost,
  endedRequest: PlanningRequestRow,
  input: { readonly sessionId: string; readonly actor: string; readonly reason: string },
): string {
  const retryId = ulid(host.now());
  tx(host.db, () => {
    const changed = host.db
      .query(
        `UPDATE planning_requests SET status = 'cancelled', task_id = NULL, retry_request_id = ?, updated_at = ?
         WHERE id = ? AND status IN ('failed','cancelled') AND retry_request_id IS NULL`,
      )
      .run(retryId, host.now(), endedRequest.id).changes;
    if (changed !== 1)
      throw new ConductorError("conflict", `planning request ${endedRequest.id} changed while retrying`);
    createPlanningRequest(host.db, {
      id: retryId,
      sessionId: input.sessionId,
      taskId: endedRequest.task_id,
      goal: endedRequest.goal,
      now: host.now(),
    });
    audit(
      host.db,
      host.now(),
      input.actor,
      "planning.retried",
      "planning_request",
      endedRequest.id,
      { status: endedRequest.status },
      {
        retryRequestId: retryId,
        reason: input.reason,
      },
    );
  });
  return retryId;
}

/**
 * Turns new tasks into planning requests. The plan is drafted by the agent in
 * the first attached session; the unique index on task_id makes a second
 * request for the same task impossible.
 */
export async function planNewTasks(host: PlanDraftHost, limit = 10): Promise<number> {
  if (!host.config.policy.autoPlanFromTasks) return 0;
  const session = checkedRow(
    sessionRowSchema,
    host.db
      .query("SELECT * FROM sessions WHERE attached_at IS NOT NULL AND detached_at IS NULL ORDER BY created_at LIMIT 1")
      .get(),
  );
  if (!session) return 0;
  const tasks = checkedRows(
    taskRowSchema,
    host.db
      .query(
        `SELECT t.* FROM tasks t
       WHERE t.status = 'new' AND t.dedupe_key NOT LIKE 'idea:%'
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
  try {
    // Every planned piece of work is merged; the planner cannot opt out of it.
    const proposal = { ...parsePlanProposal(summary), finish: undefined };
    validateProposal(proposal);
    const plan = createDraftPlan(host.db, (input) => createPlan(host, input), request.session_id, proposal);
    updatePlanningRequest(host.db, request.id, { status: "draft_created", planId: plan.id }, now);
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
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Keep enough of the reply to tell "empty summary" from "unparseable plan".
    const hint = summary
      ? ` (reply ${summary.length} chars, starts: ${summary.slice(0, 160).replace(/\s+/g, " ")})`
      : " (empty reply)";
    failPlanningRequest(host, request, `${message}${hint}`, now);
  }
}

/** Records why a planning turn gave no plan. An idea is then asked again. */
export function failPlanningRequest(
  host: PlanDraftHost,
  request: PlanningRequestRow,
  error: string,
  now: number,
): void {
  updatePlanningRequest(host.db, request.id, { status: "failed", error }, now);
  audit(host.db, now, "system", "planning.failed", "planning_request", request.id, undefined, { error });
}
