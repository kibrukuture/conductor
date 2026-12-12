import { z } from "zod";
import { readTaskRequest } from "#src/capabilities/plans/application/idea/idea-task.ts";
import type { PlanDraftHost } from "#src/capabilities/plans/application/plan-draft.ts";
import { audit, cancelPlan, getTask, setTaskStatus, updatePlanningRequest } from "#src/engine/domain.ts";
import { getSession } from "#src/engine/store.ts";
import { ConductorError } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const sessionIdRowSchema = z.object({ runtime_session_id: z.string() });

/**
 * Ends an idea for good. What was built for it is never merged; the record of
 * it stays. The agent working on it is stopped, other ideas go on.
 */
export async function cancelIdea(host: Pick<PlanDraftHost, "db" | "now" | "runtime">, taskId: string): Promise<string> {
  const { db } = host;
  const now = host.now();
  const task = getTask(db, taskId);
  if (!task) throw new ConductorError("not_found", `order ${taskId}`);
  const request = readTaskRequest(host, taskId);
  const sessions = task.plan_id
    ? checkedRows(
        sessionIdRowSchema,
        db
          .query(
            `SELECT DISTINCT se.runtime_session_id FROM runs r
             JOIN sessions se ON se.id = r.session_id JOIN steps s ON s.id = r.step_id
             WHERE r.status = 'running' AND s.plan_id = ?`,
          )
          .all(task.plan_id),
      )
    : [request && getSession(db, request.session_id)].filter((session) => session !== null);
  tx(db, () => {
    if (task.plan_id) cancelPlan(db, task.plan_id, now, "the owner cancelled the order");
    else if (request) updatePlanningRequest(db, request.id, { status: "cancelled" }, now);
    setTaskStatus(db, taskId, "dropped", now);
    audit(db, now, "owner", "idea.cancelled", "task", taskId);
  });
  for (const session of sessions) await host.runtime.interrupt(session.runtime_session_id).catch(() => undefined);
  return task.title;
}
