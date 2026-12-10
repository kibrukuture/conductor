import type { Database } from "bun:sqlite";
import { type PlanRow, type StepInput, validatePlanSteps } from "#src/engine/store.ts";
import { ConductorError, isRecord, textOf } from "#src/shared/core.ts";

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

/** Accepts ```json and a bare ``` fence. */
const FENCED_JSON = /```(?:json)?[^\n]*\n([\s\S]*?)```/i;
/** An opening fence line with no closing fence is a cut reply, not a missing fence. */
const FENCE_OPEN = /```(?:json)?[^\n]*\n/i;

export function extractFencedJson(text: string): string | null {
  return FENCED_JSON.exec(text ?? "")?.[1] ?? null;
}

/** Extracts the first fenced json block. Anything outside the fence is ignored. */
export function parsePlanProposal(text: string): PlanProposal {
  const source = text ?? "";
  const match = FENCED_JSON.exec(source);
  if (!match) {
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
    parsed = JSON.parse(match[1] ?? "");
  } catch (error) {
    throw new ConductorError(
      "invalid_input",
      `malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new ConductorError("invalid_input", "the proposal must be a JSON object");
  }
  // Tolerate the common near-misses: `id` for `key`, and a missing title.
  const rawSteps = Array.isArray(parsed["steps"]) ? parsed["steps"] : [];
  const steps: ProposedStep[] = [];
  for (const entry of rawSteps) {
    if (!isRecord(entry)) continue;
    const id = typeof entry["id"] === "string" ? entry["id"] : undefined;
    const key = typeof entry["key"] === "string" ? entry["key"] : (id ?? "");
    const title = typeof entry["title"] === "string" ? entry["title"] : key || id || "step";
    const description = typeof entry["description"] === "string" ? entry["description"] : "";
    const acceptance = Array.isArray(entry["acceptance"]) ? entry["acceptance"] : [];
    steps.push({ ...entry, key, title, description, acceptance });
  }
  const rawSummary = typeof parsed["goal"] === "string" ? parsed["goal"] : "";
  const rawTitle = typeof parsed["title"] === "string" ? parsed["title"] : "";
  const finishProposal = isRecord(parsed["finish"]) ? parsed["finish"] : undefined;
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
    const raw: unknown = JSON.parse(fenced);
    if (isRecord(raw) && raw["complete"] === true) return { reason: textOf(raw["reason"]) || "goal complete" };
  } catch {
    return null;
  }
  return null;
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
