import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { ConductorError } from "#src/shared/core.ts";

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
