import type { Database } from "bun:sqlite";
import { type PlanRow, type StepInput, validatePlanSteps } from "#src/engine/store.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface ProposedStep extends StepInput {
  acceptance: unknown[];
}

export interface PlanProposal {
  title: string;
  goal: string;
  steps: ProposedStep[];
}

/** Accepts ```json and a bare ``` fence. */
const FENCED_JSON = /```(?:json)?[^\n]*\n([\s\S]*?)```/i;

export function extractFencedJson(text: string): string | null {
  return FENCED_JSON.exec(text ?? "")?.[1] ?? null;
}

/** Extracts the first fenced json block. Anything outside the fence is ignored. */
export function parsePlanProposal(text: string): PlanProposal {
  const match = FENCED_JSON.exec(text ?? "");
  if (!match) throw new ConductorError("invalid_input", "no fenced json block found");
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1] ?? "");
  } catch (error) {
    throw new ConductorError(
      "invalid_input",
      `malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConductorError("invalid_input", "the proposal must be a JSON object");
  }
  const proposal = parsed as PlanProposal;
  // Tolerate the common near-misses: `id` for `key`, and a missing title.
  proposal.steps = (proposal.steps ?? []).map((step) => {
    const raw = step as ProposedStep & { id?: string };
    return { ...raw, key: raw.key ?? raw.id ?? "", title: raw.title ?? raw.key ?? raw.id ?? "step" };
  });
  if (typeof proposal.title !== "string" || !proposal.title.trim()) {
    proposal.title = (proposal.goal ?? proposal.steps[0]?.title ?? "Untitled plan").slice(0, 80);
  }
  return proposal;
}

/** A campaign ends when the planner replies with {"complete": true}. */
export function parseCompletion(text: string): { reason: string } | null {
  const fenced = extractFencedJson(text ?? "");
  if (!fenced) return null;
  try {
    const parsed = JSON.parse(fenced);
    if (parsed && parsed.complete === true) return { reason: String(parsed.reason ?? "goal complete") };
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
    author: "planner",
  });
  db.query("UPDATE plan_versions SET diff_json = ?, reason = ? WHERE plan_id = ? AND version = 1").run(
    JSON.stringify(proposal),
    "planner proposal",
    plan.id,
  );
  return plan;
}
