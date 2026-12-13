import {
  CHECK_RULES,
  type ConductorCheck,
  formatVerdict,
  isPassingState,
  summarizeVerdict,
} from "#src/capabilities/enforcement/index.ts";
import { findingsAdded } from "#src/capabilities/plans/application/evidence/old-findings.ts";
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

/**
 * Conductor's own check of one step's commit. A step answers for what it
 * broke; what the project already had when the step started is the clean-up's to
 * fix. A clean-up step also answers for the files it was given.
 */
export function checkStepCommit(
  checkTarget: ConductorCheck,
  request: {
    readonly root: string;
    readonly base: string;
    readonly head: string;
    readonly filesToClean: readonly string[] | null;
  },
): StepCheck {
  const verdict = checkTarget(request.root, { ref: request.head });
  if (isPassingState(verdict.state)) return { kind: "passed" };
  const summary = summarizeVerdict(verdict);
  if (verdict.state === "error") return { kind: "postponed", summary, output: formatVerdict(verdict) };
  const installDiagnostic = verdict.diagnostics.find((entry) => entry.ruleId === CHECK_RULES.packagesMissing.id);
  if (installDiagnostic && classifyFinalGateFailure("", installDiagnostic.message) === "transient") {
    return { kind: "postponed", summary, output: installDiagnostic.message };
  }
  const added = findingsAdded(checkTarget, request, verdict);
  if (added.kind === "unknown") return { kind: "postponed", summary: added.summary, output: added.output };
  const addedDiagnostics = verdict.diagnostics.filter(
    (diagnostic) => added.diagnostics.includes(diagnostic) || request.filesToClean?.includes(diagnostic.file) === true,
  );
  if (addedDiagnostics.length === 0) return { kind: "passed" };
  const stepVerdict = { ...verdict, diagnostics: addedDiagnostics };
  return {
    kind: "failed",
    summary: summarizeVerdict(stepVerdict),
    output: formatVerdict(stepVerdict),
    files: [...new Set(addedDiagnostics.map((diagnostic) => diagnostic.file))].slice(0, 20),
  };
}
