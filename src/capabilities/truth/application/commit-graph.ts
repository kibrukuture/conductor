import { gateApprovalId } from "#src/capabilities/approvals/index.ts";
import type { CommitRecord, HistoryIssue, StepCommitInput } from "#src/capabilities/truth/domain/commit-graph.ts";
import { ConductorError } from "#src/shared/core.ts";
import { PROTECTED_GATE_FILES } from "#src/shared/gates.ts";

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

export function isFixup(message: string): boolean {
  return (message.split("\n")[0] ?? "").startsWith("fixup! ");
}

export function validateCommit(message: string, expectedPlanId?: string): string[] {
  const trailers = parseTrailers(message);
  const issues: string[] = [];
  for (const key of REQUIRED_TRAILERS) {
    if (!trailers[key]) issues.push(`missing trailer ${key}`);
  }
  const id = trailers["Change-Id"];
  if (id && !CHANGE_ID.test(id)) issues.push(`malformed Change-Id: ${id}`);
  const attempt = trailers["Conductor-Attempt"];
  if (attempt && !/^\d+$/.test(attempt)) issues.push(`attempt is not a number: ${attempt}`);
  const evidence = trailers["Conductor-Evidence"];
  if (evidence && !evidence.startsWith("sha256:")) issues.push("evidence trailer is not sha256:...");
  if (expectedPlanId && trailers["Conductor-Plan"] !== expectedPlanId) {
    issues.push(`plan trailer is ${trailers["Conductor-Plan"] ?? "missing"}, expected ${expectedPlanId}`);
  }
  return issues;
}

/**
 * A step commit that touches a gate file must name it in a Gate-Work trailer.
 * The check runs before the commit exists, so the declaration cannot be
 * forgotten and discovered as a stale plan later.
 */
export function validateGateChanges(message: string, changedPaths: readonly string[]): string[] {
  const declared = changedPaths.filter((path) => PROTECTED_GATE_FILES.some((gate) => gate === path));
  if (declared.length === 0) return [];
  const approval = message
    .split("\n")
    .filter((line) => line.startsWith("Conductor-Gate-Work:"))
    .join(" ");
  const issues = declared
    .filter((path) => !approval.includes(path))
    .map((path) => `gate file ${path} changed without naming it in Conductor-Gate-Work`);
  if (!gateApprovalId(message)) {
    issues.push(`gate files ${declared.join(", ")} changed without a Conductor-Approval id`);
  }
  return issues;
}

/** After autosquash, one commit per step; a fixup before folding is a duplicate. */
export function validateHistory(records: readonly CommitRecord[], planId: string): HistoryIssue[] {
  const issues: HistoryIssue[] = [];
  const steps = new Set<string>();
  for (const record of records) {
    if (isFixup(record.message)) continue;
    for (const issue of validateCommit(record.message, planId)) {
      issues.push({ sha: record.sha, issue });
    }
    const step = parseTrailers(record.message)["Conductor-Step"];
    if (!step) continue;
    if (steps.has(step)) issues.push({ sha: record.sha, issue: `duplicate commit for step ${step}` });
    steps.add(step);
  }
  return issues;
}

/** The message git's autosquash looks for. */
export function fixupMessage(stepCommitMessage: string): string {
  const title = stepCommitMessage.split("\n")[0] ?? "";
  if (!title) throw new ConductorError("invalid_input", "a fixup needs the step commit title");
  return `fixup! ${title}`;
}

export function fixupArgs(stepCommitSha: string): string[] {
  return ["commit", "--fixup", stepCommitSha];
}

export function autosquashArgs(baseCommit: string): string[] {
  return ["rebase", "--autosquash", "--interactive", baseCommit];
}
