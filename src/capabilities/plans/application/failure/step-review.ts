import type { Database } from "bun:sqlite";
import { z } from "zod";
import { runsProgram, storedAcceptance } from "#src/agent/acceptance.ts";
import { extractFencedJson } from "#src/agent/planner.ts";
import { composePrompt } from "#src/agent/prompt.ts";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { renderCodeRules } from "#src/capabilities/enforcement/index.ts";
import {
  type IdeaTaskHost,
  openPlanningSession,
  sendWhenIdle,
} from "#src/capabilities/plans/application/idea/idea-task.ts";
import { failPlanningRequest, type PlanDraftHost } from "#src/capabilities/plans/application/plan-draft.ts";
import { validatePlanSteps } from "#src/capabilities/plans/application/validate-plan.ts";
import { stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { planningRequestRowSchema } from "#src/engine/domain/types.ts";
import { audit, createPlanningRequest, indexFor, updatePlanningRequest } from "#src/engine/domain.ts";
import type { PlanningRequestRow, StepRow } from "#src/engine/rows.ts";
import { getPlan } from "#src/engine/store.ts";
import { ConductorError, mustExist, parseJson, toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, jsonOr, textListSchema } from "#src/shared/schema.ts";

/**
 * Judges a step that no repair could pass. The step itself can be wrong: it may
 * ask for something the code rules forbid, or check the wrong thing, and then
 * no agent can ever pass it.
 *
 * The judge is a fresh session, never the agent that keeps failing. It can only
 * replace a criterion that failed, one by one, with a command that runs a
 * program. It cannot remove one, touch one that passed, change the goal of the
 * plan, or reach the checks Conductor runs on every commit.
 */

/** Evidence Conductor asks for itself is not the planner's to change. */
const REPLACEABLE_KINDS: ReadonlySet<AcceptanceCriterion["kind"]> = new Set(["command", "file", "sql", "event"]);

const stepFailureSchema = z.object({
  summary: z.string().optional(),
  output: z.string().optional(),
  failedCriteria: z.array(z.number().int()).optional(),
  agentMessage: z.string().nullish(),
});
type StepFailure = z.infer<typeof stepFailureSchema>;

const failureRowSchema = z.object({ failure_json: z.string().nullable() });

const reasonSchema = z.string().trim().min(1);

const reviewReplySchema = z.discriminatedUnion("verdict", [
  z.object({ verdict: z.literal("step_is_right"), reason: reasonSchema }),
  z.object({
    verdict: z.literal("step_is_wrong"),
    reason: reasonSchema,
    title: z.string().trim().min(1),
    description: z.string().trim().min(1),
    replacements: z
      .array(z.object({ criterion: z.number().int(), command: z.string().trim().min(1), reason: reasonSchema }))
      .min(1),
  }),
]);
type ReviewReply = z.infer<typeof reviewReplySchema>;
type StepCorrection = Extract<ReviewReply, { verdict: "step_is_wrong" }>;

/** `waiting`: the judge has not answered yet. `finished`: there is nothing to change. */
export type StepReviewState = "waiting" | "corrected" | "finished";

function readStep(db: Database, stepId: string): StepRow | null {
  return checkedRow(stepRowSchema, db.query("SELECT * FROM steps WHERE id = ?").get(stepId));
}

function readStepFailure(db: Database, step: StepRow): StepFailure {
  const run = getLatestRunForStep(db, step.id);
  if (!run) return {};
  const attempt = checkedRow(
    failureRowSchema,
    db.query("SELECT failure_json FROM attempts WHERE run_id = ? ORDER BY number DESC LIMIT 1").get(run.id),
  );
  return jsonOr(stepFailureSchema, attempt?.failure_json, {});
}

/** The failed criteria the judge may replace, by their place in the step's list. */
function replaceableIndexes(step: StepRow, failure: StepFailure): number[] {
  const criteria = storedAcceptance(step.acceptance_json);
  return (failure.failedCriteria ?? []).filter((index) => {
    const criterion = criteria[index];
    return criterion !== undefined && REPLACEABLE_KINDS.has(criterion.kind);
  });
}

function readLatestReview(db: Database, step: StepRow): PlanningRequestRow | null {
  return checkedRow(
    planningRequestRowSchema,
    db
      .query(
        `SELECT * FROM planning_requests WHERE step_id = ? AND created_at >= ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(step.id, step.escalated_at ?? 0),
  );
}

function composeReviewPrompt(host: PlanDraftHost, step: StepRow): string {
  const failure = readStepFailure(host.db, step);
  const replaceableKeys = new Set(replaceableIndexes(step, failure));
  const criteria = storedAcceptance(step.acceptance_json).map(
    (criterion, index) =>
      `${index}. [${replaceableKeys.has(index) ? "failed, may be replaced" : "may not be changed"}] ${JSON.stringify(criterion)}`,
  );
  return composePrompt(
    {
      goal: getPlan(host.db, step.plan_id)?.goal ?? "",
      step: {
        key: "__step_review",
        title: "Judge a step that keeps failing",
        description:
          "Another agent could not pass the step below after repair, research and a stronger model. Find out which is wrong: the work, or the step. Read the code and run commands to find out. Assume the step is right unless you can prove that it cannot be passed, or that a failed criterion checks the wrong thing.",
      },
      acceptance: [],
      constraints: [
        "Reply with exactly one fenced json block.",
        'If the step can be passed: {"verdict": "step_is_right", "reason": string}',
        'If the step is wrong: {"verdict": "step_is_wrong", "reason": string, "title": string, "description": string, "replacements": [{"criterion": number, "command": string, "reason": string}]}',
        "A replacement is a command that runs a program and fails when the behaviour the step was meant to add is missing. It must prove at least as much as the criterion it replaces.",
        "The corrected title and description ask for the same result, only in a way that is possible.",
      ],
      context: {
        taskBody: `## The step\n${step.title}\n\n${step.description}\n\n## Its criteria\n${criteria.join("\n")}`,
      },
      previousAttempt: {
        summary: failure.summary ?? "",
        exitCode: null,
        outputTail: [failure.agentMessage ? `The agent said: ${failure.agentMessage}` : "", failure.output ?? ""]
          .filter((text) => text !== "")
          .join("\n\n"),
      },
      notDo: ["Do not edit files in this turn.", "Do not make a check easier because the work is hard."],
      codeRules: renderCodeRules(),
      verification: {
        command: "(no command: your reply is the verdict)",
        expected: "one fenced json block matching the shape",
      },
    },
    {
      tokenBudget: host.config.prompt.tokenBudget,
      secrets: host.config.runtime.token ? [host.config.runtime.token] : [],
      delta: false,
    },
  ).text;
}

/**
 * Moves the review of a blocked step forward. A judge that cannot be reached or
 * gives no usable answer ends the review, so the step goes on with its repairs.
 */
export async function reviewStep(host: IdeaTaskHost, step: StepRow): Promise<StepReviewState> {
  const review = readLatestReview(host.db, step);
  if (review && review.status !== "pending") return review.status === "draft_created" ? "corrected" : "finished";
  if (!review) {
    if (replaceableIndexes(step, readStepFailure(host.db, step)).length === 0) return "finished";
    try {
      const sessionId = await openPlanningSession(host, `judge ${step.title}`);
      createPlanningRequest(host.db, {
        id: ulid(),
        sessionId,
        stepId: step.id,
        goal: `judge step ${step.key}`,
        now: host.now,
      });
    } catch (error) {
      host.logger.warn("the stuck step could not be judged", { stepId: step.id, error: String(error).slice(0, 300) });
      return "finished";
    }
  } else if (host.now - review.created_at > host.config.daemon.maxRunMs) {
    failPlanningRequest(host, review, "no reply came", host.now);
    return "finished";
  } else if (review.run_id) {
    return "waiting";
  }
  const request = mustExist(readLatestReview(host.db, step), "step review");
  await sendWhenIdle(host, request, composeReviewPrompt(host, step));
  return "waiting";
}

function correctedCriteria(step: StepRow, correction: StepCorrection, failure: StepFailure): AcceptanceCriterion[] {
  const replaceableKeys = new Set(replaceableIndexes(step, failure));
  const criteria = storedAcceptance(step.acceptance_json);
  for (const replacement of correction.replacements) {
    // Deleting the index also refuses a second replacement of the same criterion.
    if (!replaceableKeys.delete(replacement.criterion)) {
      throw new ConductorError("invalid_input", `criterion ${replacement.criterion} may not be replaced`);
    }
    if (!runsProgram(replacement.command)) {
      throw new ConductorError("invalid_input", `the new command proves nothing: ${replacement.command}`);
    }
    criteria[replacement.criterion] = { kind: "command", command: replacement.command };
  }
  return criteria;
}

function correctStep(host: PlanDraftHost, step: StepRow, correction: StepCorrection, now: number): void {
  const acceptance = correctedCriteria(step, correction, readStepFailure(host.db, step));
  const { title, description } = correction;
  const dependencyKeys = textListSchema.parse(parseJson(step.depends_on_json));
  validatePlanSteps(
    [{ key: step.key, title, description, acceptance, dependsOn: dependencyKeys }],
    new Set(dependencyKeys),
  );
  host.db
    .query("UPDATE steps SET title = ?, description = ?, acceptance_json = ?, updated_at = ? WHERE id = ?")
    .run(title, description, toJson(acceptance), now, step.id);
  indexFor(host.db, "step", step.id, `${title} ${description}`, now);
  audit(
    host.db,
    now,
    "system",
    "step.contract_corrected",
    "step",
    step.id,
    { title: step.title, description: step.description, acceptance: storedAcceptance(step.acceptance_json) },
    { title, description, acceptance, reason: correction.reason, replacements: correction.replacements },
  );
}

/** Applies the judge's reply, or records why it could not be used. */
export function settleStepReview(
  host: PlanDraftHost,
  request: PlanningRequestRow,
  payload: Record<string, unknown>,
  now: number,
): void {
  try {
    const summary = typeof payload["summary"] === "string" ? payload["summary"] : "";
    const step = readStep(host.db, request.step_id ?? "");
    if (step?.status !== "blocked") throw new ConductorError("conflict", "the step is no longer stuck");
    const reply = reviewReplySchema.safeParse(parseJson(extractFencedJson(summary) ?? "null"));
    if (!reply.success) throw new ConductorError("invalid_input", `not a verdict: ${z.prettifyError(reply.error)}`);
    const verdict = reply.data;
    tx(host.db, () => {
      if (verdict.verdict === "step_is_right") {
        updatePlanningRequest(host.db, request.id, { status: "cancelled", error: verdict.reason }, now);
        audit(host.db, now, "system", "step.contract_upheld", "step", step.id, undefined, { reason: verdict.reason });
        return;
      }
      correctStep(host, step, verdict, now);
      updatePlanningRequest(host.db, request.id, { status: "draft_created", planId: step.plan_id }, now);
    });
    host.logger.info("stuck step judged", { stepId: step.id, verdict: verdict.verdict, reason: verdict.reason });
  } catch (error) {
    failPlanningRequest(host, request, error instanceof Error ? error.message : String(error), now);
  }
}
