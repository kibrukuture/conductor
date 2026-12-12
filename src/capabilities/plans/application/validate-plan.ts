import { decodeAcceptance } from "#src/agent/acceptance.ts";
import { findForbiddenFile, findScriptCommand } from "#src/capabilities/enforcement/index.ts";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { ConductorError } from "#src/shared/core.ts";

/** Keys that describe the plan handover rather than work. */
const HANDOVER_KEYS = new Set([
  "finish",
  "finish-plan",
  "finish-pr",
  "handover",
  "land",
  "land-plan",
  "merge",
  "merge-gate",
  "merge-pr",
  "open-pr",
  "pr",
  "pull-request",
  "branch-cleanup",
  "branch-delete",
]);

/** Titles that start with a handover verb and name a handover object. */
const HANDOVER_TITLE_RULE =
  /^(open|create|land|merge|finish|delete|clean\s*up|wait\s+for)\b.*\b(pull request|pull-request|pr|merge|gate|branch|plan)\b/i;

/** A handover step opens the PR, gates, merges or deletes a branch; the engine owns all of it. */
export function isHandoverStep(step: { readonly key: string; readonly title: string }): boolean {
  if (HANDOVER_KEYS.has(step.key.trim().toLowerCase())) return true;
  return HANDOVER_TITLE_RULE.test(step.title.trim());
}

/** Validates key uniqueness, dependency references and the absence of cycles. */
export function validatePlanSteps(steps: StepInput[], externalKeys: ReadonlySet<string> = new Set()): void {
  if (steps.length === 0) throw new ConductorError("invalid_input", "a plan needs at least one step");
  const keys = new Set<string>();
  for (const step of steps) {
    if (!step.key.trim()) throw new ConductorError("invalid_input", "step key is required");
    if (keys.has(step.key)) throw new ConductorError("invalid_input", `duplicate step key: ${step.key}`);
    keys.add(step.key);
  }
  for (const step of steps) {
    const acceptance = decodeAcceptance(step.acceptance);
    if (acceptance === null) {
      throw new ConductorError("invalid_input", `step ${step.key} has an acceptance criterion of an unknown shape`);
    }
    for (const criterion of acceptance) {
      const text = criterion.kind === "command" ? criterion.command : criterion.kind === "file" ? criterion.path : "";
      const scriptCommand = criterion.kind === "command" ? findScriptCommand(criterion.command) : null;
      if (scriptCommand) {
        throw new ConductorError(
          "invalid_input",
          `the acceptance of step ${step.key} runs \`${scriptCommand}\`, a script of package.json; the project writes those itself, so it proves nothing. Name the program: \`bun test test/name.test.ts\` or \`bun src/cli.ts\``,
        );
      }
      const forbiddenFile = findForbiddenFile(text);
      if (forbiddenFile === null) continue;
      throw new ConductorError(
        "invalid_input",
        `the acceptance of step ${step.key} names ${forbiddenFile.path}, which Conductor never accepts: ${forbiddenFile.rule.message}. ${forbiddenFile.rule.fixRecipe} Conductor checks this rule itself, so the acceptance must not name such a file`,
      );
    }
  }
  for (const step of steps) {
    if (isHandoverStep(step)) {
      throw new ConductorError(
        "invalid_input",
        `step ${step.key} is a plan handover step; the engine owns the pull request, merge, gate and branch delete`,
      );
    }
  }
  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (!keys.has(dep) && !externalKeys.has(dep)) {
        throw new ConductorError("invalid_input", `unknown dependency ${dep} on step ${step.key}`);
      }
    }
  }
  const byKey = new Map(steps.map((s) => [s.key, s]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string): void => {
    if (visited.has(key)) return;
    if (visiting.has(key)) throw new ConductorError("invalid_input", `dependency cycle at ${key}`);
    visiting.add(key);
    for (const dep of byKey.get(key)?.dependsOn ?? []) visit(dep);
    visiting.delete(key);
    visited.add(key);
  };
  for (const step of steps) visit(step.key);
}
