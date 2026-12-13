import type { Database } from "bun:sqlite";
import { type PlanRow, type StepInput, validatePlanSteps } from "#src/engine/store.ts";
import { asRecord, ConductorError, parseJson, textOf } from "#src/shared/core.ts";

export interface ProposedStep extends StepInput {
  acceptance: unknown[];
}

export interface ProposedFinish {
  readonly status?: string | undefined;
}

export interface PlanProposal {
  title: string;
  goal: string;
  steps: ProposedStep[];
  /** The engine fills the finish; a planner may only declare it as none. */
  finish?: ProposedFinish | undefined;
}

/** The finish is part of the plan contract; the engine fills and executes it. */
export const WORK_ONLY_RULE =
  "The finish (open or reuse the pull request, gate, merge, branch delete) is part of the plan contract and is filled by the engine. Do not add a finish, pull request, merge, gate or branch-delete step. Emit work steps only.";

/**
 * Accepts ```json and a bare ``` fence. The closing fence starts a line: JSON
 * has no raw line break inside a string, so a ``` within a command never ends it.
 */
const FENCED_JSON = /```(?:json)?[^\n]*\n([\s\S]*?\n)[ \t]*```/i;
/** A short reply may close the fence right behind the JSON. */
const TIGHT_FENCED_JSON = /```(?:json)?[^\n]*\n([^\n]*?)```/i;
/** An opening fence line with no closing fence is a cut reply, not a missing fence. */
const FENCE_OPEN = /```(?:json)?[^\n]*\n/i;

export function extractFencedJson(text: string): string | null {
  return (FENCED_JSON.exec(text ?? "") ?? TIGHT_FENCED_JSON.exec(text ?? ""))?.[1] ?? null;
}

/** Extracts the first fenced json block. Anything outside the fence is ignored. */
export function parsePlanProposal(text: string): PlanProposal {
  const source = text ?? "";
  const planText = extractFencedJson(source);
  if (planText === null) {
    if (FENCE_OPEN.test(source)) {
      throw new ConductorError(
        "invalid_input",
        "the reply was truncated before the closing fence; the plan JSON is incomplete",
      );
    }
    throw new ConductorError("invalid_input", "no fenced json block found");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(planText);
  } catch (error) {
    throw new ConductorError(
      "invalid_input",
      `malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsedRecord = asRecord(parsed);
  if (!parsedRecord) {
    throw new ConductorError("invalid_input", "the proposal must be a JSON object");
  }
  // Tolerate the common near-misses: `id` for `key`, and a missing title.
  const rawSteps = Array.isArray(parsedRecord["steps"]) ? parsedRecord["steps"] : [];
  const steps: ProposedStep[] = [];
  for (const entry of rawSteps) {
    const entryRecord = asRecord(entry);
    if (!entryRecord) continue;
    const id = typeof entryRecord["id"] === "string" ? entryRecord["id"] : undefined;
    const key = typeof entryRecord["key"] === "string" ? entryRecord["key"] : (id ?? "");
    const title = typeof entryRecord["title"] === "string" ? entryRecord["title"] : key || id || "step";
    const description = typeof entryRecord["description"] === "string" ? entryRecord["description"] : "";
    const acceptance = Array.isArray(entryRecord["acceptance"]) ? entryRecord["acceptance"] : [];
    steps.push({ ...entryRecord, key, title, description, acceptance });
  }
  const rawSummary = typeof parsedRecord["goal"] === "string" ? parsedRecord["goal"] : "";
  const rawTitle = typeof parsedRecord["title"] === "string" ? parsedRecord["title"] : "";
  const finishProposal = asRecord(parsedRecord["finish"]) ?? undefined;
  return {
    title: rawTitle.trim() ? rawTitle : (rawSummary || steps[0]?.title || "Untitled plan").slice(0, 80),
    goal: rawSummary,
    steps,
    ...(finishProposal
      ? { finish: { status: typeof finishProposal["status"] === "string" ? finishProposal["status"] : undefined } }
      : {}),
  };
}

/** A campaign ends when the planner replies with {"complete": true}. */
export function parseCompletion(text: string): { reason: string } | null {
  const fenced = extractFencedJson(text ?? "");
  if (!fenced) return null;
  try {
    const raw = asRecord(JSON.parse(fenced));
    if (raw?.["complete"] === true) return { reason: textOf(raw["reason"]) || "goal complete" };
  } catch {
    return null;
  }
  return null;
}

/**
 * The planner's word that there is nothing honest to plan, or null when it
 * says no such thing. A plan without steps that gives its reason says the same.
 */
export function parseNoWork(text: string): string | null {
  const reply = asRecord(parseJson(extractFencedJson(text) ?? ""));
  const reason = textOf(reply?.["noWork"]).trim();
  if (reason) return reason;
  const hasNoSteps = Array.isArray(reply?.["steps"]) && reply["steps"].length === 0;
  return (hasNoSteps && textOf(reply["goal"]).trim()) || null;
}

export function validateProposal(proposal: PlanProposal): void {
  if (!proposal || typeof proposal !== "object") throw new ConductorError("invalid_input", "proposal is required");
  if (typeof proposal.title !== "string" || !proposal.title.trim()) {
    throw new ConductorError("invalid_input", "proposal title is required");
  }
  if (typeof proposal.goal !== "string" || !proposal.goal.trim()) {
    throw new ConductorError("invalid_input", "proposal goal is required");
  }
  if (proposal.finish !== undefined && proposal.finish.status !== undefined && proposal.finish.status !== "none") {
    throw new ConductorError(
      "invalid_input",
      `the finish is engine-owned; the planner may only declare status none, received ${proposal.finish.status}`,
    );
  }
  if (!Array.isArray(proposal.steps) || proposal.steps.length === 0) {
    throw new ConductorError("invalid_input", "proposal needs at least one step");
  }
  const keys = new Set<string>();
  for (const step of proposal.steps) {
    if (typeof step.key !== "string" || !step.key.trim()) {
      throw new ConductorError("invalid_input", "every step needs a key");
    }
    if (keys.has(step.key)) throw new ConductorError("invalid_input", `duplicate step key: ${step.key}`);
    keys.add(step.key);
  }
  for (const step of proposal.steps) {
    if (!Array.isArray(step.acceptance) || step.acceptance.length === 0) {
      throw new ConductorError("invalid_input", `step ${step.key} has no acceptance criteria`);
    }
    if (step.acceptance.some((criterion) => asRecord(criterion)?.["kind"] === "clean")) {
      throw new ConductorError("invalid_input", `step ${step.key} uses "clean", which only Conductor plans with`);
    }
    for (const dep of step.dependsOn ?? []) {
      if (!keys.has(dep)) throw new ConductorError("invalid_input", `unknown dependency ${dep} on step ${step.key}`);
    }
  }
  // Reuses the DAG checks: unique keys, known dependencies, no cycles.
  validatePlanSteps(proposal.steps);
}

/** Stores the proposal as a draft plan and records it in plan_versions. */
export function createDraftPlan(
  db: Database,
  createPlan: (input: {
    sessionId: string;
    title: string;
    goal: string;
    steps: StepInput[];
    finish?: ProposedFinish | undefined;
    author?: string;
  }) => PlanRow,
  sessionId: string,
  proposal: PlanProposal,
): PlanRow {
  validateProposal(proposal);
  const plan = createPlan({
    sessionId,
    title: proposal.title,
    goal: proposal.goal,
    steps: proposal.steps,
    ...(proposal.finish ? { finish: proposal.finish } : {}),
    author: "planner",
  });
  db.query("UPDATE plan_versions SET diff_json = ?, reason = ? WHERE plan_id = ? AND version = 1").run(
    JSON.stringify(proposal),
    "planner proposal",
    plan.id,
  );
  return plan;
}
