import { z } from "zod";
import type { PlanDraftHost } from "#src/capabilities/plans/application/plan-draft.ts";
import {
  failPlanningRequest,
  previousRejection,
  replacePlanningRequest,
  saysNoWork,
  sendPlanningPrompt,
} from "#src/capabilities/plans/application/plan-draft.ts";
import { finishRetryDelayMs } from "#src/capabilities/truth/index.ts";
import { addTaskFiles, type OwnerFile } from "#src/engine/domain/task-files.ts";
import { planningRequestRowSchema, taskRowSchema } from "#src/engine/domain/types.ts";
import { audit, createPlanningRequest, upsertTask } from "#src/engine/domain.ts";
import type { PlanningRequestRow, TaskRow } from "#src/engine/rows.ts";
import { getSession } from "#src/engine/store.ts";
import { ConductorError, hashString, mustExist, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";

const readIdeaErrorRowSchema = z.object({ error: z.string().nullable() });

const readRefusalRowSchema = z.object({ reason: z.string() });

const openIdeaSessionRowSchema = z.object({ id: z.string(), root_path: z.string() });

/** After this many rejected plans in one session, the next one starts fresh. */
const REPLIES_PER_SESSION = 3;

export interface IdeaTaskHost extends PlanDraftHost {
  ensureSession(input: { workspaceId: string; runtimeSessionId: string }): { readonly id: string };
}

/**
 * Stores the owner's idea, so a crash cannot lose it. Giving the same idea
 * again while it is unfinished continues it instead of starting a second one.
 */
export function submitIdea(
  host: Pick<PlanDraftHost, "db" | "now">,
  idea: string,
  files: readonly OwnerFile[] = [],
): TaskRow {
  const text = idea.trim();
  if (!text) throw new ConductorError("invalid_input", "the idea is empty");
  const keyPrefix = `idea:${hashString(`${text}${files.map((file) => `\n${file.path}`).join("")}`)}:`;
  const unfinished = listUnfinishedIdeas(host).find((task) => task.dedupe_key.startsWith(keyPrefix));
  if (unfinished) return unfinished;
  const id = ulid();
  const body =
    files.length > 0 ? `${text}\n\nFiles from the owner: ${files.map((file) => file.name).join(", ")}` : text;
  return tx(host.db, () => {
    const { task } = upsertTask(host.db, {
      source: "manual",
      sourceId: id,
      title: (text.split("\n")[0] ?? text).slice(0, 120),
      body,
      dedupeKey: `${keyPrefix}${id}`,
      now: host.now(),
    });
    addTaskFiles(host.db, task.id, files, host.now());
    return task;
  });
}

/** Every idea that has no plan yet, or whose plan has not ended. */
export function listUnfinishedIdeas(host: Pick<PlanDraftHost, "db">): TaskRow[] {
  return checkedRows(
    taskRowSchema,
    host.db
      .query(
        `SELECT t.* FROM tasks t LEFT JOIN plans p ON p.id = t.plan_id
         WHERE t.dedupe_key LIKE 'idea:%'
           AND (t.status = 'new' OR (p.id IS NOT NULL AND p.status NOT IN ('done','cancelled')))
         ORDER BY t.created_at, t.id`,
      )
      .all(),
  );
}

/** The newest idea, finished or not. */
export function latestIdeaId(host: Pick<PlanDraftHost, "db">): string | null {
  const row = checkedRow(
    idRowSchema,
    host.db
      .query("SELECT id FROM tasks WHERE dedupe_key LIKE 'idea:%' ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(),
  );
  return row?.id ?? null;
}

/** Why an idea has no plan yet, or null when its first planning turn is under way. */
export function readIdeaError(host: Pick<PlanDraftHost, "db">, taskId: string): string | null {
  const request = readTaskRequest(host, taskId);
  if (request) return request.error ?? previousRejection(host, request.id);
  const errorRecord = checkedRow(
    readIdeaErrorRowSchema,
    host.db
      .query(
        `SELECT json_extract(after_json, '$.error') AS error FROM audit_log
         WHERE action = 'idea.delayed' AND entity_id = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(taskId),
  );
  return errorRecord?.error ?? null;
}

/** Why an order ended without work, when two planners found nothing honest to do. */
export function readRefusal(host: Pick<PlanDraftHost, "db">, taskId: string): string | null {
  const row = checkedRow(
    readRefusalRowSchema,
    host.db
      .query(
        `SELECT json_extract(after_json, '$.reason') AS reason FROM audit_log
         WHERE action = 'idea.refused' AND entity_id = ? ORDER BY rowid DESC LIMIT 1`,
      )
      .get(taskId),
  );
  return row?.reason ?? null;
}

/** The current planning request of a task, if it was ever asked for a plan. */
export function readTaskRequest(host: Pick<PlanDraftHost, "db">, taskId: string): PlanningRequestRow | null {
  return checkedRow(
    planningRequestRowSchema,
    host.db.query("SELECT * FROM planning_requests WHERE task_id = ?").get(taskId),
  );
}

/**
 * Moves every idea one step closer to a plan. No failure ends an idea: a
 * runtime that is down, a reply that never comes and a plan that cannot be
 * read are all tried again, less often the longer it has been going on.
 */
export async function planIdeaTasks(host: IdeaTaskHost): Promise<number> {
  if (host.isKilled?.() ?? false) return 0;
  const tasks = listUnfinishedIdeas(host).filter((task) => task.status === "new");
  let sentCount = 0;
  for (const task of tasks) {
    try {
      if (await advanceIdea(host, task)) sentCount++;
    } catch (error) {
      // Remembering the time here is what spaces out the next try.
      host.db.query("UPDATE tasks SET updated_at = ? WHERE id = ?").run(host.now(), task.id);
      const message = String(error).slice(0, 300);
      audit(host.db, host.now(), "system", "idea.delayed", "task", task.id, undefined, { error: message });
      host.logger.warn("the idea could not be sent yet; it is tried again", { taskId: task.id, error: message });
    }
  }
  return sentCount;
}

async function advanceIdea(host: IdeaTaskHost, task: TaskRow): Promise<boolean> {
  const request = readTaskRequest(host, task.id);
  const retryDelayMs = finishRetryDelayMs(task.created_at, host.now());
  // A task that was touched after it was created had a failed try.
  const hasRecentRetry = task.updated_at > task.created_at && host.now() - task.updated_at < retryDelayMs;
  if (hasRecentRetry) return false;

  if (!request) {
    const sessionId = await openPlanningSession(host, task.title);
    const goal = task.body ?? task.title;
    createPlanningRequest(host.db, { id: ulid(), sessionId, taskId: task.id, goal, now: host.now() });
    return sendWhenIdle(host, mustExist(readTaskRequest(host, task.id), "planning request"));
  }
  if (request.status === "pending") {
    if (host.now() - request.updated_at > host.config.daemon.maxRunMs) {
      failPlanningRequest(
        host,
        request,
        request.run_id ? "no reply came" : "the session never became free",
        host.now(),
      );
      return false;
    }
    return request.run_id ? false : sendWhenIdle(host, request);
  }
  // A second opinion has nothing to wait for.
  if (!saysNoWork(request) && host.now() - request.updated_at < retryDelayMs) return false;
  const sessionId = (await isSessionUsable(host, request))
    ? request.session_id
    : await openPlanningSession(host, task.title);
  const reason = request.error ?? "the request was cancelled";
  replacePlanningRequest(host, request, { sessionId, actor: "system", reason });
  return sendWhenIdle(host, mustExist(readTaskRequest(host, task.id), "planning request"));
}

/** A new session may still be answering its first message. */
export async function sendWhenIdle(host: IdeaTaskHost, request: PlanningRequestRow, prompt?: string): Promise<boolean> {
  const session = mustExist(getSession(host.db, request.session_id), "session");
  try {
    if ((await host.runtime.getSession(session.runtime_session_id)).status === "busy") return false;
    await sendPlanningPrompt(host, request, prompt);
    return true;
  } catch (error) {
    failPlanningRequest(host, request, String(error).slice(0, 300), host.now());
    return false;
  }
}

/** Each idea, and each judgement of a stuck step, gets a session of its own, so they never share a context. */
export async function openPlanningSession(host: IdeaTaskHost, title: string): Promise<string> {
  if (!host.runtime.createSession) {
    throw new ConductorError("invalid_input", `runtime ${host.runtime.id} cannot start a session`);
  }
  const workspace = mustExist(
    checkedRow(
      openIdeaSessionRowSchema,
      host.db.query("SELECT id, root_path FROM workspaces WHERE root_path = ?").get(host.workspaceRoot ?? ""),
    ),
    "workspace",
  );
  const runtimeSession = await host.runtime.createSession(
    { id: workspace.id, rootPath: workspace.root_path },
    {
      title: `Conductor: ${title}`,
      message: "Reply with exactly: ready. Conductor sends the work in the next message.",
    },
  );
  const session = host.ensureSession({ workspaceId: workspace.id, runtimeSessionId: runtimeSession.id });
  host.attachSession(session.id, "system");
  return session.id;
}

/**
 * The same session keeps what the agent learned about the project. It is left
 * when it is gone, still hangs on the last turn, keeps giving bad plans, or
 * sees nothing to do: the second opinion must be a fresh one.
 */
async function isSessionUsable(host: IdeaTaskHost, request: PlanningRequestRow): Promise<boolean> {
  if (saysNoWork(request)) return false;
  const session = getSession(host.db, request.session_id);
  if (typeof session?.attached_at !== "number" || session.detached_at !== null) return false;
  const requestCount = mustExist(
    checkedRow(
      countRowSchema,
      host.db
        .query(
          `WITH RECURSIVE earlier(id) AS (
             SELECT ?
             UNION ALL SELECT p.id FROM planning_requests p JOIN earlier e ON p.retry_request_id = e.id
           )
           SELECT COUNT(*) AS n FROM planning_requests p JOIN earlier e ON p.id = e.id WHERE p.session_id = ?`,
        )
        .get(request.id, session.id),
    ),
    "row",
  ).n;
  if (requestCount >= REPLIES_PER_SESSION) return false;
  try {
    return (await host.runtime.getSession(session.runtime_session_id)).status !== "busy";
  } catch (error) {
    if (error instanceof ConductorError && error.code === "not_found") return false;
    throw error;
  }
}
