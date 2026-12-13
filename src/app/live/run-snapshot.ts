import type { Database } from "bun:sqlite";
import { z } from "zod";
import { redactSecrets } from "#src/agent/prompt.ts";
import { type EventLine, readEventLines } from "#src/app/live/event-line.ts";
import {
  getPlan,
  getPlanFinish,
  getPlanSteps,
  type PlanRow,
  readIdeaError,
  readRefusal,
  readTaskRequest,
  type StepRow,
} from "#src/capabilities/plans/index.ts";
import { readRuntimePause } from "#src/capabilities/runs/index.ts";
import { mainBranch } from "#src/capabilities/truth/index.ts";
import { getTask } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { getSession } from "#src/engine/store.ts";
import type { AgentAction } from "#src/runtime/runtime/types.ts";
import { GIT } from "#src/shared/git.ts";
import { checkedRow, checkedRows, jsonOrNull } from "#src/shared/schema.ts";

/** Everything the live screen shows about one idea, read fresh from the database. */

export type StepState = "waiting" | "coding" | "checking" | "fixing" | "stuck" | "done" | "dropped";

export interface StepLine {
  readonly title: string;
  readonly state: StepState;
  /** Time the agent spent on it, over every try. */
  readonly workedMs: number;
  /** Why it was sent back, oldest first. */
  readonly fixes: readonly string[];
}

type IdeaState = "planning" | "working" | "finishing" | "stuck" | "paused" | "merged" | "cancelled";

/** What a merged idea left behind. */
export interface IdeaSummary {
  readonly goal: string;
  readonly changedPaths: readonly string[];
  readonly checkCount: number;
}

export interface IdeaSnapshot {
  readonly title: string;
  readonly state: IdeaState;
  readonly elapsedMs: number;
  readonly steps: readonly StepLine[];
  /** What is happening this moment, or null when nothing is. */
  readonly now: string | null;
  readonly events: readonly EventLine[];
  readonly summary: IdeaSummary | null;
  /** Why the order ended without work, or null. */
  readonly refusal: string | null;
}

export interface RunSnapshot {
  readonly project: string;
  readonly now: number;
  /** The branch finished work is merged into. */
  readonly base: string;
  readonly ideas: readonly IdeaSnapshot[];
}

const STEP_STATES: Readonly<Record<string, StepState>> = {
  pending: "waiting",
  ready: "waiting",
  running: "coding",
  verifying: "checking",
  unverified: "checking",
  stale: "checking",
  repairing: "fixing",
  blocked: "stuck",
  done: "done",
  cancelled: "dropped",
};

const stepTimeRowSchema = z.object({ step_id: z.string(), first_at: z.number(), worked_ms: z.number() });
const acceptanceSchema = z.array(z.looseObject({ kind: z.string() }));
const stepKeysSchema = z.array(z.string());
const stepFixRowSchema = z.object({ entity_id: z.string(), remedy: z.string().nullable() });
const activeRunRowSchema = z.object({ runtime_session_id: z.string(), started_at: z.number().nullable() });

export async function readRunSnapshot(conductor: Conductor, taskIdList: readonly string[]): Promise<RunSnapshot> {
  const now = conductor.clock.now();
  const ideaSnapshots = await Promise.all(taskIdList.map((taskId) => readIdea(conductor, taskId, now)));
  return {
    project: conductor.workspaceRoot.split("/").pop() ?? conductor.workspaceRoot,
    now,
    base: mainBranch(conductor.workspaceRoot),
    ideas: ideaSnapshots.filter((idea) => idea !== null),
  };
}

async function readIdea(conductor: Conductor, taskId: string, now: number): Promise<IdeaSnapshot | null> {
  const { db } = conductor;
  const task = getTask(db, taskId);
  if (!task) return null;
  const plan = task.plan_id ? getPlan(db, task.plan_id) : null;
  const events = readEventLines(db, { planId: plan?.id ?? null, since: task.created_at });
  if (!plan) {
    return {
      title: task.title,
      state: task.status === "dropped" ? "cancelled" : "planning",
      elapsedMs: now - task.created_at,
      steps: [],
      now: task.status === "dropped" ? null : await planningText(conductor, taskId, now),
      events,
      summary: null,
      refusal: readRefusal(conductor, taskId),
    };
  }
  const steps = readSteps(db, plan, now);
  const state = ideaState(plan, steps);
  return {
    title: plan.title,
    state,
    elapsedMs: (plan.completed_at ?? now) - task.created_at,
    steps,
    now: await currentText(conductor, plan, state, steps, now),
    events,
    summary: state === "merged" ? readSummary(conductor, plan) : null,
    refusal: null,
  };
}

function readSteps(db: Database, plan: PlanRow, now: number): StepLine[] {
  const times = new Map(
    checkedRows(
      stepTimeRowSchema,
      db
        .query(
          `SELECT r.step_id, MIN(r.started_at) AS first_at, SUM(MAX(0, COALESCE(r.ended_at, CASE WHEN r.status = 'running' THEN ?1 END, r.started_at) - r.started_at)) AS worked_ms
           FROM runs r JOIN steps s ON s.id = r.step_id
           WHERE s.plan_id = ?2 AND r.started_at IS NOT NULL GROUP BY r.step_id`,
        )
        .all(now, plan.id),
    ).map((row) => [row.step_id, row]),
  );
  const fixes = Map.groupBy(
    checkedRows(
      stepFixRowSchema,
      db
        .query(
          `SELECT a.entity_id, json_extract(a.after_json, '$.remedy') AS remedy
           FROM audit_log a JOIN steps s ON s.id = a.entity_id
           WHERE a.action = 'step.repair_requested' AND s.plan_id = ? ORDER BY a.at, a.rowid`,
        )
        .all(plan.id),
    ),
    (row) => row.entity_id,
  );
  const firstTimes = new Map([...times].map(([id, row]) => [id, row.first_at]));
  return orderedSteps(getPlanSteps(db, plan.id), firstTimes).map((step) => ({
    title: step.title,
    state: STEP_STATES[step.status] ?? "waiting",
    workedMs: times.get(step.id)?.worked_ms ?? 0,
    fixes: (fixes.get(step.id) ?? []).map((row) => row.remedy ?? "a check failed"),
  }));
}

/** Steps in the order they ran, then the waiting ones in the order they can run. */
function orderedSteps(steps: readonly StepRow[], firstTimes: ReadonlyMap<string, number>): StepRow[] {
  const orderedRows = steps
    .filter((step) => firstTimes.has(step.id))
    .toSorted((a, b) => (firstTimes.get(a.id) ?? 0) - (firstTimes.get(b.id) ?? 0));
  let waitingSteps = steps.filter((step) => !firstTimes.has(step.id));
  while (waitingSteps.length > 0) {
    const waitingKeys = new Set(waitingSteps.map((step) => step.key));
    const readySteps = waitingSteps.filter((step) =>
      (jsonOrNull(stepKeysSchema, step.depends_on_json) ?? []).every((key) => !waitingKeys.has(key)),
    );
    // A circle cannot run, but it must not hang the screen either.
    const nextSteps = readySteps.length > 0 ? readySteps : waitingSteps;
    orderedRows.push(...nextSteps);
    waitingSteps = waitingSteps.filter((step) => !nextSteps.includes(step));
  }
  return orderedRows;
}

function ideaState(plan: PlanRow, steps: readonly StepLine[]): IdeaState {
  if (plan.status === "done") return "merged";
  if (plan.status === "cancelled") return "cancelled";
  if (plan.status === "paused") return "paused";
  if (plan.status === "blocked") return "stuck";
  const isWorkDone = steps.length > 0 && steps.every((step) => step.state === "done" || step.state === "dropped");
  return isWorkDone ? "finishing" : "working";
}

/** A pause the model caused ends by itself, and the owner must not think it waits for them. */
export function pausedText(conductor: Pick<Conductor, "db">, plan: PlanRow): string {
  const pause = readRuntimePause(conductor.db, plan.id);
  if (!pause) return "Paused";
  const cause = pause.reason.split("): ").slice(1).join("): ").trim() || "the conversation was lost";
  const timeText = new Date(pause.resumesAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `Waiting for the model: ${cause.replace(/\.$/, "")}. Going on by itself at ${timeText}`;
}

/** What the agent does for the plan, or why it is asked for it again. */
async function planningText(conductor: Conductor, taskId: string, now: number): Promise<string> {
  if (conductor.isKilled()) return "Stopped";
  const error = readIdeaError(conductor, taskId);
  const request = readTaskRequest(conductor, taskId);
  const session = request?.run_id && request.status === "pending" ? getSession(conductor.db, request.session_id) : null;
  const action = session ? await conductor.runtime.lastAction?.(session.runtime_session_id).catch(() => null) : null;
  if (action && action.at >= (request?.created_at ?? 0)) return actionText(conductor, action, now);
  return error ? `Planning again after: ${error}` : "The agent is reading the project and planning the work";
}

function actionText(conductor: Conductor, action: AgentAction, now: number): string {
  const text = redactSecrets(action.text).text.replaceAll(`${conductor.workspaceRoot}/`, "");
  const ageSeconds = Math.max(0, Math.round((now - action.at) / 1000));
  if (ageSeconds < 20) return text;
  const ageText = ageSeconds < 120 ? `${ageSeconds}s` : `${Math.floor(ageSeconds / 60)} minutes`;
  return `The model is thinking, ${ageText} so far. Before that: ${text}`;
}

async function currentText(
  conductor: Conductor,
  plan: PlanRow,
  state: IdeaState,
  steps: readonly StepLine[],
  now: number,
): Promise<string | null> {
  if (state === "merged" || state === "cancelled") return null;
  if (conductor.isKilled()) return "Stopped";
  if (state === "paused") return pausedText(conductor, plan);
  if (state === "finishing") {
    if (plan.finish_status === "waiting") return "Waiting for the project's own checks on GitHub";
    return plan.final_check_status === "passed" ? "Merging" : "Checking the whole project against Conductor's rules";
  }
  const activeRun = checkedRow(
    activeRunRowSchema,
    conductor.db
      .query(
        `SELECT se.runtime_session_id, r.started_at FROM runs r
         JOIN steps s ON s.id = r.step_id JOIN sessions se ON se.id = r.session_id
         WHERE s.plan_id = ? AND r.status = 'running' ORDER BY r.created_at DESC LIMIT 1`,
      )
      .get(plan.id),
  );
  if (activeRun) {
    const action = await conductor.runtime.lastAction?.(activeRun.runtime_session_id).catch(() => null);
    const isFresh = action && action.at >= (activeRun.started_at ?? 0);
    return isFresh ? actionText(conductor, action, now) : "The agent is reading and thinking";
  }
  if (steps.some((step) => step.state === "checking")) return "Running the project's tests and Conductor's rules";
  if (state === "stuck") return "Stuck; Conductor is looking for another way";
  return "Getting the next step ready";
}

function readSummary(conductor: Conductor, plan: PlanRow): IdeaSummary {
  const mergeCommit = getPlanFinish(conductor.db, plan.id)?.finish_merge_commit;
  const rangeRefs = mergeCommit && plan.base_commit ? [plan.base_commit, mergeCommit] : null;
  const names = rangeRefs ? changedNames(conductor.workspaceRoot, rangeRefs) : "";
  const checks = getPlanSteps(conductor.db, plan.id).map((step) => checksOf(step.acceptance_json));
  return {
    goal: plan.goal,
    changedPaths: names.split("\n").filter(Boolean),
    checkCount: checks.reduce((sum, count) => sum + count, 0),
  };
}

function changedNames(root: string, rangeRefs: readonly string[]): string {
  const run = Bun.spawnSync([...GIT, "-C", root, "diff", "--name-only", ...rangeRefs], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return run.exitCode === 0 ? run.stdout.toString() : "";
}

function checksOf(acceptanceJson: string): number {
  return jsonOrNull(acceptanceSchema, acceptanceJson)?.length ?? 0;
}
