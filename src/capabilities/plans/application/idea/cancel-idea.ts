import type { Database } from "bun:sqlite";
import { z } from "zod";
import { readTaskRequest } from "#src/capabilities/plans/application/idea/idea-task.ts";
import type { PlanDraftHost } from "#src/capabilities/plans/application/plan-draft.ts";
import { audit, cancelPlan, getTask, setTaskStatus, updatePlanningRequest } from "#src/engine/domain.ts";
import { getPlanSteps, getSession } from "#src/engine/store.ts";
import { ConductorError, messageOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const sessionIdRowSchema = z.object({ runtime_session_id: z.string() });

/** The agent conversations working on any of these steps right now. */
export function listRunningSessions(db: Database, stepIds: readonly string[]): string[] {
  const marks = stepIds.map(() => "?").join(",");
  return checkedRows(
    sessionIdRowSchema,
    db
      .query(
        `SELECT DISTINCT se.runtime_session_id FROM runs r JOIN sessions se ON se.id = r.session_id
         WHERE r.status = 'running' AND r.step_id IN (${marks})`,
      )
      .all(...stepIds),
  ).map((row) => row.runtime_session_id);
}

/** Who ended an idea, and why. */
export interface IdeaCancellation {
  readonly actor: "owner" | "system";
  readonly reason: string;
}

/**
 * Ends an idea for good. What was built for it is never merged; the record of
 * it stays. The agent working on it is stopped, other ideas go on.
 */
export async function cancelIdea(
  host: Pick<PlanDraftHost, "db" | "now" | "runtime" | "logger">,
  taskId: string,
  { actor, reason }: IdeaCancellation = { actor: "owner", reason: "the owner cancelled the order" },
): Promise<string> {
  const { db } = host;
  const now = host.now();
  const task = getTask(db, taskId);
  if (!task) throw new ConductorError("not_found", `order ${taskId}`);
  const request = readTaskRequest(host, taskId);
  const planningSession = request && getSession(db, request.session_id);
  const sessions = task.plan_id
    ? listRunningSessions(
        db,
        getPlanSteps(db, task.plan_id).map((step) => step.id),
      )
    : planningSession
      ? [planningSession.runtime_session_id]
      : [];
  tx(db, () => {
    if (task.plan_id) cancelPlan(db, task.plan_id, now, reason);
    else if (request) updatePlanningRequest(db, request.id, { status: "cancelled" }, now);
    setTaskStatus(db, taskId, "dropped", now);
    audit(db, now, actor, "idea.cancelled", "task", taskId, undefined, { reason });
  });
  for (const session of sessions) {
    // An agent that is gone already is as good as stopped, and a real failure is seen by the reaper.
    await host.runtime.interrupt(session).catch((error: unknown) => {
      host.logger.warn("an agent could not be stopped", { error: messageOf(error) });
    });
  }
  return task.title;
}
