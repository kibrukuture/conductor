import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ComposedPrompt, composePrompt, estimateTokens } from "#src/agent/prompt.ts";
import { detectResearchTriggers, researchInstruction, researchText } from "#src/agent/research.ts";
import { renderSkills, type Skill, selectSkills } from "#src/agent/skills.ts";
import { type AcceptanceCriterion, acceptanceToCommand } from "#src/agent/verify.ts";
import { buildCheckpoint, renderCheckpoint } from "#src/capabilities/compaction/index.ts";
import { currentStepLevel } from "#src/capabilities/plans/application/escalation.ts";
import {
  dogfoodArtifactPath,
  dogfoodInstruction,
  dogfoodSurfaces,
} from "#src/capabilities/plans/application/evidence/dogfood-evidence.ts";
import { APPROACH_FILE, APPROACH_STEP_KEY } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import { LEVEL_ORDERS } from "#src/capabilities/plans/application/repair-levels.ts";
import { getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { getWorkspace, recall } from "#src/engine/domain.ts";
import type { PlanRow, SessionRow, StepRow } from "#src/engine/rows.ts";
import { statusLine } from "#src/engine/status-line.ts";
import { statusPlan } from "#src/engine/status-model.ts";
import { getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { resolveInside } from "#src/shared/fs.ts";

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
 * The plan is a document in the workspace, not a paragraph repeated in every
 * prompt. It is regenerated right before each dispatch so it is always the
 * state the agent is about to act on.
 */
export function writePlanDocument(
  host: PromptCompositionHost,
  plan: PlanRow,
  currentStep: StepRow,
  rootPath: string,
): string {
  const relative = `.conductor/plans/${plan.id}.md`;
  const absolute = resolveInside(rootPath, relative);
  const steps = getPlanSteps(host.db, plan.id);
  const carriedKeys = rowsOf<{ key: string }>(
    host.db
      .query("SELECT key FROM steps WHERE plan_id = ? AND plan_version < ? AND status = 'done' ORDER BY created_at")
      .all(plan.id, plan.version),
  ).map((entry) => entry.key);
  const box = (status: string) => (status === "done" ? "[x]" : status === "cancelled" ? "[-]" : "[ ]");
  const blockedStep = steps.find((step) => step.dispatch_blocked_json !== null);
  const blocked = blockedStep
    ? parseJson<{ gate?: string; detail?: string } | null>(blockedStep.dispatch_blocked_json, null)
    : null;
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
    `# Plan: ${plan.title}`,
    "",
    `Goal: ${plan.goal}`,
    `Status: ${plan.status} (version ${plan.version})`,
    `Branch: ${plan.branch ?? "unrecorded"}${plan.base_commit ? ` (base ${plan.base_commit.slice(0, 12)})` : " (no base: workspace outside a repository)"}`,
    `Current step: ${currentPhase}`,
    ...(blocked?.gate ? [`Dispatch: waiting on ${blocked.gate} (${blocked.detail ?? ""})`] : []),
    "",
    "## Finish (engine-owned)",
    `Status: ${finishStatus}`,
    `Detail: ${planProjection?.finishDetail ?? "no record"}`,
    ...(planProjection?.finishNextRetryAt
      ? [`Retry at: ${new Date(planProjection.finishNextRetryAt).toISOString()}`]
      : []),
    "",
    "## Steps (authoritative)",
    ...steps.map(
      (s) => `- ${box(s.status)} ${s.key}: ${s.title} [${s.status}, attempts ${s.attempt_count}/${s.max_attempts}]`,
    ),
    "",
    ...(carriedKeys.length > 0 ? [`Done in earlier versions: ${carriedKeys.join(", ")}`, ""] : []),
    ...(steps.some((s) => s.key === APPROACH_STEP_KEY) ? [`Approach file: ${APPROACH_FILE}`, ""] : []),
    "## Rules",
    "Agent rules:",
    "- Work only inside the workspace root.",
    "- Do not push to the default branch. Use the conductor/ branch prefix.",
    "- Do not force push and do not delete branches.",
    "- Do not print or commit secrets, including the .conductor directory.",
    "Engine rules:",
    "- The engine finish opens or reuses the plan pull request.",
    "- It waits for the required gate on the exact head and merges.",
    "- It records the merge commit and deletes the plan branch after the merge.",
    "- These steps belong to the engine; the agent must not perform them.",
    "",
    "## Step details",
    ...steps.flatMap((s) => [
      `### ${s.key}: ${s.title}`,
      s.description,
      `Acceptance: ${s.acceptance_json}`,
      s.depends_on_json !== "[]" ? `Depends on: ${s.depends_on_json}` : "",
      "",
    ]),
    `Continue from the ${currentStep.key} step. Do not restart completed steps.`,
  ].filter((line) => line !== "");
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, `${lines.join("\n")}\n`);
  return relative;
}

/**
 * An explicit profile wins. `auto` reads the plan: a step that runs a command
 * or describes a code change gets the deliberate discipline.
 */
export function resolvePromptProfile(host: PromptCompositionHost, planId: string): "concise" | "deliberate" {
  const configured = host.config.prompt.profile;
  if (configured === "concise" || configured === "deliberate") return configured;
  const isCodePlan = getPlanSteps(host.db, planId).some((step) => {
    const acceptance = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []);
    if (acceptance.some((criterion) => criterion.kind === "command")) return true;
    return /\b(fix|implement|build|refactor|migrate|debug)\b/i.test(`${step.title} ${step.description}`);
  });
  return isCodePlan ? "deliberate" : "concise";
}

/**
 * AGENTS.md re-injected after a handoff, bounded and read only inside the
 * workspace root. A symlink that escapes the root is never followed.
 */
function projectRules(host: PromptCompositionHost, session: SessionRow): string | undefined {
  const workspace = getWorkspace(host.db, session.workspace_id);
  if (!workspace) return undefined;
  let text: string;
  try {
    const path = resolveInside(workspace.root_path, "AGENTS.md");
    if (!existsSync(path)) return undefined;
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const cap = host.config.compaction.contextReinjectTokens;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (estimateTokens([...lines, line].join("\n")) > cap) {
      lines.push("[...truncated]");
      break;
    }
    lines.push(line);
  }
  return lines.join("\n");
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
  options: { planDocumentPath?: string | undefined; hasContextPressure?: boolean | undefined } = {},
): ComposedPrompt {
  const rulesSession = options.hasContextPressure ? getSession(host.db, plan.session_id) : null;
  const acceptance = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []);
  const verification = acceptanceToCommand(acceptance);
  const previousRun = getLatestRunForStep(host.db, step.id);
  const previousAttempt = previousRun
    ? rowOf<{
        failure_json: string | null;
      }>(host.db.query("SELECT * FROM attempts WHERE run_id = ? ORDER BY number DESC LIMIT 1").get(previousRun.id))
    : null;
  // A verification failure writes failure_json. A failed or stalled turn only
  // writes the run summary, so fall back to it: the repair prompt must carry
  // what actually went wrong either way.
  const failure = previousAttempt?.failure_json
    ? parseJson<{ summary?: string; output?: string }>(previousAttempt.failure_json, {})
    : previousRun?.summary && ["failed", "uncertain", "cancelled"].includes(previousRun.status)
      ? { summary: previousRun.summary, output: "" }
      : undefined;
  const artifactPaths = previousRun
    ? rowsOf<{ path: string }>(host.db.query("SELECT path FROM artifacts WHERE run_id = ?").all(previousRun.id)).map(
        (a) => a.path,
      )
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
  // the verification command. The plan lives in the plan document, not here.
  const composed = composePrompt(
    {
      goal: plan.goal,
      step: { key: step.key, title: step.title, description: step.description },
      acceptance,
      constraints: [],
      context: {
        planDocumentPath: options.planDocumentPath,
        artifactPaths,
        approachFile: hasApproach ? APPROACH_FILE : undefined,
        contextPressure: options.hasContextPressure,
        memory: memoryFor(host, step, plan),
        researchInstruction: researchTriggers.length > 0 ? researchInstruction(step.key, researchTriggers) : undefined,
        dogfoodInstruction:
          expected.length > 0 ? dogfoodInstruction(step.key, expected, dogfoodArtifactPath(step.key)) : undefined,
        repairOrders: repairOrdersFor(host, step),
        projectRules: rulesSession ? projectRules(host, rulesSession) : undefined,
        checkpoint: rulesSession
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
      verification,
    },
    {
      tokenBudget: host.config.prompt.tokenBudget,
      secrets: [host.config.runtime.token].filter((s): s is string => !!s),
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
