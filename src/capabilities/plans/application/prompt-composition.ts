import type { Database } from "bun:sqlite";
import { z } from "zod";
import { storedAcceptance } from "#src/agent/acceptance.ts";
import { type ComposedPrompt, composePrompt, estimateTokens } from "#src/agent/prompt.ts";
import { detectResearchTriggers, researchInstruction, researchText } from "#src/agent/research.ts";
import { renderSkills, type Skill, selectSkills } from "#src/agent/skills.ts";
import { acceptanceToCommand } from "#src/agent/verify.ts";
import { buildCheckpoint, renderCheckpoint } from "#src/capabilities/compaction/index.ts";
import { renderCodeRules } from "#src/capabilities/enforcement/index.ts";
import { currentStepLevel } from "#src/capabilities/plans/application/escalation.ts";
import {
  dogfoodArtifactPath,
  dogfoodInstruction,
  dogfoodSurfaces,
} from "#src/capabilities/plans/application/evidence/dogfood-evidence.ts";
import { APPROACH_FILE, APPROACH_STEP_KEY } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import { LEVEL_ORDERS } from "#src/capabilities/plans/application/repair-levels.ts";
import { getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { recall } from "#src/engine/domain.ts";
import type { PlanRow, StepRow } from "#src/engine/rows.ts";
import { statusLine } from "#src/engine/status-line.ts";
import { statusPlan } from "#src/engine/status-model.ts";
import { getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { checkedRow, checkedRows, jsonOr, jsonOrNull } from "#src/shared/schema.ts";

const blockedGateSchema = z.object({ gate: z.string().nullish(), detail: z.string().nullish() });

const attemptFailureSchema = z.object({ summary: z.string().nullish(), output: z.string().nullish() });

const planSummaryRowSchema = z.object({ key: z.string() });

const composeForStepRowSchema = z.object({ failure_json: z.string().nullable() });

const stepPathRowSchema = z.object({ path: z.string() });

/** The state prompt composition reads. */
export interface PromptCompositionHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly skills: Skill[];
  readonly now?: number | undefined;
  readonly ownerId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  isKilled?(): boolean;
}

/**
 * The plan as Conductor holds it, carried inside every prompt. Nothing is
 * written into the project: the agent cannot edit it, a new session gets the
 * whole picture in its first message, and no file outside the worktree has to
 * be readable.
 */
export function planSummary(host: PromptCompositionHost, plan: PlanRow, currentStep: StepRow): string {
  const steps = getPlanSteps(host.db, plan.id);
  const carriedKeys = checkedRows(
    planSummaryRowSchema,
    host.db
      .query("SELECT key FROM steps WHERE plan_id = ? AND plan_version < ? AND status = 'done' ORDER BY created_at")
      .all(plan.id, plan.version),
  ).map((entry) => entry.key);
  const box = (status: string) => (status === "done" ? "[x]" : status === "cancelled" ? "[-]" : "[ ]");
  const blockedStep = steps.find((step) => step.dispatch_blocked_json !== null);
  const blocked = blockedStep ? jsonOrNull(blockedGateSchema, blockedStep.dispatch_blocked_json) : null;
  const planProjection = statusPlan(host.db, plan.id);
  const isWorkDone = steps.every((step) => step.status === "done" || step.status === "cancelled");
  const finishStatus = planProjection?.finishStatus ?? "none";
  const currentPhase =
    finishStatus !== "none" || (isWorkDone && plan.final_check_status === "passed")
      ? "Finish"
      : isWorkDone && plan.final_check_status === "pending"
        ? "Final check"
        : currentStep.key;
  const lines = [
    `Plan: ${plan.title}`,
    `Goal: ${plan.goal}`,
    `Status: ${plan.status} (version ${plan.version})`,
    `Branch: ${plan.branch ?? "unrecorded"}${plan.base_commit ? ` (base ${plan.base_commit.slice(0, 12)})` : " (no base: workspace outside a repository)"}`,
    `Current step: ${currentPhase}`,
    ...(blocked?.gate ? [`Dispatch: waiting on ${blocked.gate} (${blocked.detail ?? ""})`] : []),
    "",
    "### Finish (engine-owned)",
    `Status: ${finishStatus}`,
    `Detail: ${planProjection?.finishDetail ?? "no record"}`,
    ...(planProjection?.finishNextRetryAt
      ? [`Retry at: ${new Date(planProjection.finishNextRetryAt).toISOString()}`]
      : []),
    "",
    ...(carriedKeys.length > 0 ? [`Done in earlier versions: ${carriedKeys.join(", ")}`, ""] : []),
    ...(steps.some((s) => s.key === APPROACH_STEP_KEY) ? [`Approach file: ${APPROACH_FILE}`, ""] : []),
    "### Rules",
    "Agent rules:",
    "- Work only inside the workspace root.",
    "- Do not push to the default branch. Use the conductor/ branch prefix.",
    "- Do not force push and do not delete branches.",
    "- Do not print or commit secrets.",
    "Engine rules:",
    "- The engine finish opens or reuses the plan pull request.",
    "- It waits for the required gate on the exact head and merges.",
    "- It records the merge commit and deletes the plan branch after the merge.",
    "- These steps belong to the engine; the agent must not perform them.",
    "",
    `Continue from the ${currentStep.key} step. Do not restart completed steps.`,
    "",
    "### Steps (authoritative)",
    ...steps.map(
      (s) => `- ${box(s.status)} ${s.key}: ${s.title} [${s.status}, attempts ${s.attempt_count}/${s.max_attempts}]`,
    ),
  ];
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * An explicit profile wins. `auto` reads the plan: a step that runs a command
 * or describes a code change gets the deliberate discipline.
 */
export function resolvePromptProfile(host: PromptCompositionHost, planId: string): "concise" | "deliberate" {
  const configured = host.config.prompt.profile;
  if (configured === "concise" || configured === "deliberate") return configured;
  const isCodePlan = getPlanSteps(host.db, planId).some((step) => {
    const acceptance = storedAcceptance(step.acceptance_json);
    if (acceptance.some((criterion) => criterion.kind === "command")) return true;
    return /\b(fix|implement|build|refactor|migrate|debug)\b/i.test(`${step.title} ${step.description}`);
  });
  return isCodePlan ? "deliberate" : "concise";
}

function memoryFor(host: PromptCompositionHost, step: StepRow, plan: PlanRow): string | undefined {
  const session = getSession(host.db, plan.session_id);
  if (!session) return undefined;
  const hits = recall(host.db, `${plan.goal} ${step.title} ${step.description}`, {
    workspaceId: session.workspace_id,
    limit: 10,
  });
  const lines: string[] = [];
  for (const hit of hits) {
    const candidate = [...lines, `- ${hit.text}`].join("\n");
    if (estimateTokens(candidate) > host.config.memory.maxTokens) break;
    lines.push(`- ${hit.text}`);
  }
  return lines.length ? lines.join("\n") : undefined;
}

export function composeForStep(
  host: PromptCompositionHost,
  step: StepRow,
  plan: PlanRow,
  options: { hasContextPressure?: boolean | undefined } = {},
): ComposedPrompt {
  const acceptance = storedAcceptance(step.acceptance_json);
  const verification = acceptanceToCommand(acceptance);
  const previousRun = getLatestRunForStep(host.db, step.id);
  const previousAttempt = previousRun
    ? checkedRow(
        composeForStepRowSchema,
        host.db.query("SELECT * FROM attempts WHERE run_id = ? ORDER BY number DESC LIMIT 1").get(previousRun.id),
      )
    : null;
  // A verification failure writes failure_json. A failed or stalled turn only
  // writes the run summary, so fall back to it: the repair prompt must carry
  // what actually went wrong either way.
  const failure = previousAttempt?.failure_json
    ? jsonOr(attemptFailureSchema, previousAttempt.failure_json, {})
    : previousRun?.summary && ["failed", "uncertain", "cancelled"].includes(previousRun.status)
      ? { summary: previousRun.summary, output: "" }
      : undefined;
  const artifactPaths = previousRun
    ? checkedRows(
        stepPathRowSchema,
        host.db.query("SELECT path FROM artifacts WHERE run_id = ?").all(previousRun.id),
      ).map((a) => a.path)
    : [];
  const hasApproach = getPlanSteps(host.db, plan.id).some((s) => s.key === APPROACH_STEP_KEY);
  const researchTriggers = detectResearchTriggers(
    researchText({ title: step.title, description: step.description, acceptance }),
  );
  const hasDogfoodArtifact = acceptance.some(
    (criterion) => criterion.kind === "artifact" && criterion.path === dogfoodArtifactPath(step.key),
  );
  const expected = hasDogfoodArtifact
    ? dogfoodSurfaces({ title: step.title, description: step.description, acceptance })
    : [];
  // Every prompt is a delta: the step, its acceptance, the last failure and
  // the verification command, with the plan summary Conductor holds.
  const composed = composePrompt(
    {
      goal: plan.goal,
      step: { key: step.key, title: step.title, description: step.description },
      acceptance,
      constraints: [],
      plan: planSummary(host, plan, step),
      context: {
        artifactPaths,
        approachFile: hasApproach ? APPROACH_FILE : undefined,
        contextPressure: options.hasContextPressure,
        memory: memoryFor(host, step, plan),
        researchInstruction: researchTriggers.length > 0 ? researchInstruction(step.key, researchTriggers) : undefined,
        dogfoodInstruction:
          expected.length > 0 ? dogfoodInstruction(step.key, expected, dogfoodArtifactPath(step.key)) : undefined,
        repairOrders: repairOrdersFor(host, step),
        checkpoint: options.hasContextPressure
          ? renderCheckpoint(buildCheckpoint(host.db, plan.id), host.config.compaction.checkpointTokens)
          : undefined,
        skills: renderSkills(
          selectSkills(host.skills, {
            text: `${plan.goal}\n${step.title}\n${step.description}`,
            limit: host.config.skills.limit,
            maxTokens: host.config.skills.maxTokens,
          }),
        ),
      },
      previousAttempt: failure
        ? { summary: failure.summary ?? "previous attempt failed", exitCode: null, outputTail: failure.output ?? "" }
        : undefined,
      notDo: ["Do not modify unrelated files.", "Do not commit the .conductor directory."],
      codeRules: renderCodeRules(),
      verification,
    },
    {
      tokenBudget: host.config.prompt.tokenBudget,
      secrets: host.config.runtime.token ? [host.config.runtime.token] : [],
      delta: true,
      deliberate: resolvePromptProfile(host, plan.id) === "deliberate",
    },
  );
  return { ...composed, text: `${statusLine(host)}\n\n${composed.text}` };
}

/**
 * Once a step has been stuck, every attempt carries the orders of the level it
 * reached: research, a stronger model, a new approach. A step that never got
 * stuck gets none.
 */
function repairOrdersFor(host: PromptCompositionHost, step: StepRow): string | undefined {
  const level = currentStepLevel(host.db, step.id);
  if (level === "repair" && step.escalated_at === null) return undefined;
  return [...LEVEL_ORDERS[level], "Never weaken, skip or delete a check or a test to make it pass; fix the work."].join(
    "\n",
  );
}
