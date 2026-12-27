import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import * as ts from "typescript-compiler";
import { readApps } from "#src/capabilities/enforcement/application/project-apps.ts";
import { setUpCopy } from "#src/capabilities/enforcement/application/project-setup.ts";
import { copiesIn } from "#src/capabilities/enforcement/application/spare-code.ts";
import { scanSyntax } from "#src/capabilities/enforcement/application/syntax-scan.ts";
import { readTargetTree, releaseTargetTree } from "#src/capabilities/enforcement/application/target-tree.ts";
import { checkApp } from "#src/capabilities/enforcement/application/type-check.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import {
  type CheckDiagnostic,
  type CheckVerdict,
  stateOfDiagnostics,
} from "#src/capabilities/enforcement/domain/verdict.ts";

/** Bumped whenever a rule is added, removed or changes meaning. */
export const CHECKER_VERSION = `cts-11+typescript-${ts.version}`;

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

/** The folder of the nearest package.json above the file, relative to the tree. */
function packageDirOf(checkRoot: string, file: string): string {
  let dir = posix.dirname(file);
  while (dir !== "." && !existsSync(join(checkRoot, dir, "package.json"))) dir = posix.dirname(dir);
  return dir === "." ? "" : dir;
}

function inspect(
  targetRoot: string,
  { ref = null, isPrepared = false }: ConductorCheckOptions,
): { treeHash: string | null; diagnostics: CheckDiagnostic[] } {
  const tree = readTargetTree(targetRoot, ref);
  try {
    const diagnostics: CheckDiagnostic[] = [...tree.diagnostics];
    const checkRoot = tree.checkRoot;
    if (checkRoot === null) return { treeHash: tree.treeHash, diagnostics };
    if (isPrepared) setUpCopy(checkRoot, tree.files);
    const sources = tree.sourceFiles.map((path) => ({ path, text: readFileSync(join(checkRoot, path), "utf8") }));
    for (const { path, text } of sources) diagnostics.push(...scanSyntax(text, path, packageDirOf(checkRoot, path)));
    diagnostics.push(...copiesIn(sources));
    const apps = readApps(checkRoot, tree.sourceFiles, tree.files);
    for (const app of apps) diagnostics.push(...checkApp(checkRoot, app, tree.files));
    return { treeHash: tree.treeHash, diagnostics };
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
  let treeHash: string | null = null;
  let diagnostics: CheckDiagnostic[];
  try {
    const outcome = inspect(targetRoot, options);
    treeHash = outcome.treeHash;
    diagnostics = outcome.diagnostics;
  } catch (error) {
    diagnostics = [failure(error)];
  }
  return {
    state: stateOfDiagnostics(diagnostics),
    diagnostics,
    treeHash,
    checkerVersion: CHECKER_VERSION,
    durationMs: Math.round(performance.now() - started),
  };
}
