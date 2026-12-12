import type { Database } from "bun:sqlite";
import { z } from "zod";
import { storedAcceptance } from "#src/agent/acceptance.ts";
import { acceptanceToCommand } from "#src/agent/verify.ts";
import { getPlan, getPlanSteps } from "#src/engine/store.ts";

export const canaryFactsSchema = z.object({
  goal: z.string(),
  stepKey: z.string(),
  acceptance: z.string(),
  nextAction: z.string(),
});

export type CanaryExpected = z.infer<typeof canaryFactsSchema>;

const OPEN_STEP = new Set(["ready", "running", "verifying", "repairing"]);

/** The four facts a compacted context must still know, read from the database. */
export function expectedCanary(db: Database, planId: string): CanaryExpected {
  const plan = getPlan(db, planId);
  if (!plan) throw new Error(`unknown plan: ${planId}`);
  const steps = getPlanSteps(db, planId);
  const step =
    steps.find((candidate) => OPEN_STEP.has(candidate.status)) ??
    steps.find((candidate) => candidate.status === "pending");
  if (!step) return { goal: plan.goal, stepKey: "none", acceptance: "none", nextAction: "none" };
  const criteria = storedAcceptance(step.acceptance_json);
  const acceptance = criteria.length > 0 ? acceptanceToCommand(criteria).command : "none";
  const nextAction =
    step.status === "ready"
      ? `dispatch ${step.key}`
      : step.status === "running"
        ? `wait for ${step.key}`
        : step.status === "repairing"
          ? `repair ${step.key}`
          : step.status === "verifying"
            ? `verify ${step.key}`
            : step.status === "blocked"
              ? `unblock or repair ${step.key}`
              : `start ${step.key}`;
  return { goal: plan.goal, stepKey: step.key, acceptance, nextAction };
}

/** The question. Fixed labels, because the answer is checked mechanically. */
export function buildCanary(_expected: CanaryExpected): string {
  return [
    "Before continuing, restate these four facts from the plan, each on its own line:",
    "Goal: <the plan goal>",
    "Current step: <the step key>",
    "Acceptance: <the acceptance command, or none>",
    "Next: <the next action>",
    "",
    `If you are unsure, say unknown. Do not guess.`,
  ].join("\n");
}

function normalizeText(text: string): string {
  return text
    .trim()
    .replace(/[.,;:]+$/, "")
    .replace(/^[`*_"'[\s]+|[`*_"'\]\s]+$/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const LABEL_KEYS = ["goal", "stepKey", "acceptance", "nextAction"] as const;

const LABELS: Record<keyof CanaryExpected, RegExp> = {
  goal: /(?:^|\n)\s*[-*\s]*\**\s*goal\s*\**\s*[:=]\s*(.+)/i,
  stepKey: /(?:^|\n)\s*[-*\s]*\**\s*(?:current step|step)\s*(?:key)?\s*\**\s*[:=]\s*(.+)/i,
  acceptance: /(?:^|\n)\s*[-*\s]*\**\s*(?:acceptance(?: command)?|command)\s*\**\s*[:=]\s*(.+)/i,
  nextAction: /(?:^|\n)\s*[-*\s]*\**\s*(?:next action|next)\s*\**\s*[:=]\s*(.+)/i,
};

/**
 * Tolerant about formatting, strict about values: a plausible but wrong reply
 * must fail, which is the whole point of the canary.
 */
export function checkCanary(reply: string, expected: CanaryExpected): { isOk: boolean; wrongSections: string[] } {
  const wrongSections: string[] = [];
  for (const key of LABEL_KEYS) {
    const match = LABELS[key].exec(reply ?? "");
    const got = match ? normalizeText(match[1] ?? "") : "";
    if (!got || got !== normalizeText(expected[key])) wrongSections.push(key);
  }
  return { isOk: wrongSections.length === 0, wrongSections };
}

// ---------------------------------------------------------------- pressure
