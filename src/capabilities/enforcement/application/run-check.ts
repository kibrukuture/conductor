import * as ts from "typescript-compiler";
import type { CheckMemory } from "#src/capabilities/enforcement/application/check-memory.ts";
import { CheckSession } from "#src/capabilities/enforcement/application/check-session.ts";
import { setUpCopy } from "#src/capabilities/enforcement/application/project-setup.ts";
import { readTargetTree, releaseTargetTree } from "#src/capabilities/enforcement/application/target-tree.ts";
import { CHECK_RULES, RULES_VERSION } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import {
  type CheckDiagnostic,
  type CheckScope,
  type CheckVerdict,
  stateOfDiagnostics,
} from "#src/capabilities/enforcement/domain/verdict.ts";

/** The rules and the compiler that judged. */
export const CHECKER_VERSION = `${RULES_VERSION}+typescript-${ts.version}`;

export interface ConductorCheckOptions {
  /**
   * The commit to check. Without one, HEAD is checked and the working tree
   * must match it.
   */
  readonly ref?: string | null;
  /**
   * Judge the commit as it would be once Conductor's own setup, import paths
   * and layout were in every file. What is left then needs an agent.
   */
  readonly isPrepared?: boolean;
  /** Answers from earlier checks. Without it everything is judged from zero, which is what decides a merge. */
  readonly memory?: CheckMemory | null;
}

/** The check as a port, so a host can be given the real checker or a test stand-in. */
export type ConductorCheck = (targetRoot: string, options?: ConductorCheckOptions) => CheckVerdict;

function failure(error: unknown): CheckDiagnostic {
  const detail = error instanceof Error ? error.message : String(error);
  return {
    ruleId: CHECK_RULES.checkerFailed.id,
    file: ".",
    line: 1,
    column: 1,
    message: `${CHECK_RULES.checkerFailed.message}: ${detail}`,
    fixRecipe: CHECK_RULES.checkerFailed.fixRecipe,
  };
}

interface Inspection {
  readonly treeHash: string | null;
  readonly diagnostics: CheckDiagnostic[];
  readonly scope?: CheckScope;
}

function inspect(
  targetRoot: string,
  { ref = null, isPrepared = false, memory = null }: ConductorCheckOptions,
): Inspection {
  const tree = readTargetTree(targetRoot, ref);
  try {
    const diagnostics: CheckDiagnostic[] = [...tree.diagnostics];
    const checkRoot = tree.checkRoot;
    if (checkRoot === null) return { treeHash: tree.treeHash, diagnostics };
    if (isPrepared) setUpCopy(checkRoot, tree.files);
    const session = new CheckSession(checkRoot, memory);
    session.open(tree.files, tree.sourceFiles);
    const report = session.judge();
    return { treeHash: tree.treeHash, diagnostics: [...diagnostics, ...report.diagnostics], scope: report.scope };
  } finally {
    releaseTargetTree(tree);
  }
}

/**
 * The one Conductor check: git decides which files exist, Conductor's own
 * rules and compiler judge them, and nothing in the target can change either.
 * Any failure of the checker itself is an `error` verdict, never a pass.
 */
export function runConductorCheck(targetRoot: string, options: ConductorCheckOptions = {}): CheckVerdict {
  const started = performance.now();
  let inspection: Inspection;
  try {
    inspection = inspect(targetRoot, options);
  } catch (error) {
    inspection = { treeHash: null, diagnostics: [failure(error)] };
  }
  return {
    ...inspection,
    state: stateOfDiagnostics(inspection.diagnostics),
    checkerVersion: CHECKER_VERSION,
    durationMs: Math.round(performance.now() - started),
  };
}
