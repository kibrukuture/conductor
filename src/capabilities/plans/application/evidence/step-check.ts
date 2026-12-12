import {
  CHECK_RULES,
  type CheckDiagnostic,
  type ConductorCheck,
  formatVerdict,
  isPassingState,
  summarizeVerdict,
} from "#src/capabilities/enforcement/index.ts";
import { classifyFinalGateFailure } from "#src/capabilities/plans/application/final-gates.ts";

export type StepCheck =
  | { readonly kind: "passed" }
  /** The checker, not the work, could not do its job: try again later. */
  | { readonly kind: "postponed"; readonly summary: string; readonly output: string }
  | {
      readonly kind: "failed";
      readonly summary: string;
      readonly output: string;
      readonly files: readonly string[];
    };

/** Line numbers are left out: code that only moved is not a new finding. */
function findingKey(diagnostic: CheckDiagnostic): string {
  return `${diagnostic.ruleId}\0${diagnostic.file}\0${diagnostic.message}`;
}

/** The findings of `headDiagnostics` that `baseDiagnostics` did not have, counting repeats. */
function findingsAdded(
  baseDiagnostics: readonly CheckDiagnostic[],
  headDiagnostics: readonly CheckDiagnostic[],
): CheckDiagnostic[] {
  const counts = new Map<string, number>();
  for (const diagnostic of baseDiagnostics) {
    const key = findingKey(diagnostic);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return headDiagnostics.filter((diagnostic) => {
    const key = findingKey(diagnostic);
    const count = counts.get(key) ?? 0;
    if (count > 0) counts.set(key, count - 1);
    return count === 0;
  });
}

/**
 * Conductor's own check of one step's commit. A step answers for what it
 * broke; what the project already had when the step started is the plan's to
 * fix, and the final check holds the plan to it.
 */
export function checkStepCommit(
  checkTarget: ConductorCheck,
  request: { readonly root: string; readonly base: string; readonly head: string },
): StepCheck {
  const verdict = checkTarget(request.root, { ref: request.head });
  if (isPassingState(verdict.state)) return { kind: "passed" };
  const summary = summarizeVerdict(verdict);
  if (verdict.state === "error") return { kind: "postponed", summary, output: formatVerdict(verdict) };
  const installDiagnostic = verdict.diagnostics.find((entry) => entry.ruleId === CHECK_RULES.packagesMissing.id);
  if (installDiagnostic && classifyFinalGateFailure("", installDiagnostic.message) === "transient") {
    return { kind: "postponed", summary, output: installDiagnostic.message };
  }
  const baseVerdict = checkTarget(request.root, { ref: request.base });
  if (baseVerdict.state === "error") {
    return { kind: "postponed", summary: summarizeVerdict(baseVerdict), output: formatVerdict(baseVerdict) };
  }
  const addedDiagnostics = findingsAdded(baseVerdict.diagnostics, verdict.diagnostics);
  if (addedDiagnostics.length === 0) return { kind: "passed" };
  const stepVerdict = { ...verdict, diagnostics: addedDiagnostics };
  return {
    kind: "failed",
    summary: summarizeVerdict(stepVerdict),
    output: formatVerdict(stepVerdict),
    files: [...new Set(addedDiagnostics.map((diagnostic) => diagnostic.file))].slice(0, 20),
  };
}
