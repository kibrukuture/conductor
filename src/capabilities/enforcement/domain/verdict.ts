/**
 * The Conductor check verdict. Only `compliant` passes; every other state
 * blocks, so a checker that could not run never reads as a pass.
 */
export type CheckState = "compliant" | "noncompliant" | "unverified" | "error";

/** One finding, stable enough to feed back into a repair prompt. */
export interface CheckDiagnostic {
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
  readonly fixRecipe: string;
  /** The line as it stands in the file. Missing where a line says nothing, or holds what nobody should repeat. */
  readonly code?: string;
}

/** What the verdict is about. Code it says nothing about is named, so silence is never taken for a pass. */
export interface CheckScope {
  readonly apps: readonly { readonly folder: string; readonly kind: string; readonly fileCount: number }[];
  readonly notChecked: readonly { readonly language: string; readonly fileCount: number }[];
}

/** Where to begin when one mistake breaks many files. */
export interface FirstFix {
  readonly file: string;
  readonly line: number;
  /** How many findings are in files that use this one. */
  readonly findingCount: number;
}

export interface CheckVerdict {
  readonly state: CheckState;
  readonly diagnostics: readonly CheckDiagnostic[];
  /** The git tree that was checked, or null when no tree could be resolved. */
  readonly treeHash: string | null;
  readonly checkerVersion: string;
  readonly durationMs: number;
  /** Missing when nothing could be looked at. */
  readonly scope?: CheckScope;
  readonly firstFix?: FirstFix;
}

/** The only pass condition. Exhaustive on purpose: a new state must be decided here. */
export function isPassingState(state: CheckState): boolean {
  switch (state) {
    case "compliant":
      return true;
    case "noncompliant":
    case "unverified":
    case "error":
      return false;
  }
}

/** Rule ids that mean the checker could not judge the tree at all. */
export const ERROR_RULE_IDS: ReadonlySet<string> = new Set([
  "CTS-NOT-A-REPOSITORY",
  "CTS-NO-COMMIT",
  "CTS-CHECKER-FAILED",
]);

/** Rule ids that mean the tree may be fine but cannot be proven fine. */
export const UNVERIFIED_RULE_IDS: ReadonlySet<string> = new Set([
  "CTS-DIRTY-TREE",
  "CTS-UNSUPPORTED-FILE",
  "CTS-NO-SOURCE-FILES",
]);

/**
 * The verdict state from the findings: an error finding wins, then an
 * unverified one, then any rule finding, then compliant.
 */
export function stateOfDiagnostics(diagnostics: readonly CheckDiagnostic[]): CheckState {
  if (diagnostics.some((diagnostic) => ERROR_RULE_IDS.has(diagnostic.ruleId))) return "error";
  if (diagnostics.some((diagnostic) => UNVERIFIED_RULE_IDS.has(diagnostic.ruleId))) return "unverified";
  return diagnostics.length > 0 ? "noncompliant" : "compliant";
}
