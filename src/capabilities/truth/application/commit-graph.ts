import type { StepCommitInput } from "#src/capabilities/truth/domain/commit-graph.ts";
import { ConductorError } from "#src/shared/core.ts";

const REQUIRED_TRAILERS = [
  "Conductor-Plan",
  "Conductor-Step",
  "Conductor-Attempt",
  "Conductor-Evidence",
  "Change-Id",
] as const;

const TRAILER_LINE = /^([A-Za-z][A-Za-z0-9-]*): (.+)$/;
const CHANGE_ID = /^I[0-9a-f]{40}$/;

function safeBranchPart(text: string): string {
  return text
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
}

/** Every plan gets one branch: `conductor/<plan-id>`. */
export function planBranch(planId: string): string {
  const part = safeBranchPart(planId);
  if (!part) throw new ConductorError("invalid_input", "a plan branch needs a plan id");
  return `conductor/${part}`;
}

/** Deterministic across attempts and evidence updates. */
export function changeId(planId: string, stepId: string): string {
  const digest = new Bun.CryptoHasher("sha256").update(`${planId}\0${stepId}`).digest("hex");
  return `I${digest.slice(0, 40)}`;
}

export function commitMessage(input: StepCommitInput): string {
  if (!input.evidenceHash) throw new ConductorError("invalid_input", "a step commit needs an evidence hash");
  const trailers = [
    `Conductor-Plan: ${input.planId}`,
    `Conductor-Step: ${input.stepId}`,
    `Conductor-Attempt: ${input.attempt}`,
    `Conductor-Evidence: sha256:${input.evidenceHash}`,
    `Change-Id: ${changeId(input.planId, input.stepId)}`,
  ].join("\n");
  return [
    `conductor(step ${input.stepId}): ${input.title}`,
    "",
    `plan: ${input.planId}`,
    `step: ${input.stepKey}`,
    `acceptance: ${input.acceptance}`,
    "",
    trailers,
  ].join("\n");
}

/** Reads the trailing `Key: Value` block, as git interprets trailers. */
export function parseTrailers(message: string): Record<string, string> {
  const lines = message.trimEnd().split("\n");
  const trailers: Record<string, string> = {};
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    const match = TRAILER_LINE.exec(line);
    if (!match) break;
    const key = match[1] ?? "";
    const text = match[2] ?? "";
    trailers[key] = text;
  }
  return trailers;
}
