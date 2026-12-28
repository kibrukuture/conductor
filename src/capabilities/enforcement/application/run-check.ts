import type { CheckMemory } from "#src/capabilities/enforcement/application/check-memory.ts";
import { CheckSession } from "#src/capabilities/enforcement/application/check-session.ts";
import { withCodeLines } from "#src/capabilities/enforcement/application/code-lines.ts";
import { COMPILER_VERSION, type Compiler, withCompiler } from "#src/capabilities/enforcement/application/compiler.ts";
import { gateFindings } from "#src/capabilities/enforcement/application/gate-files.ts";
import { findRemovedTests } from "#src/capabilities/enforcement/application/removed-tests.ts";
import { scanSecrets } from "#src/capabilities/enforcement/application/secret-scan.ts";
import { readTargetTree, releaseTargetTree } from "#src/capabilities/enforcement/application/target-tree.ts";
import { readWorkFiles } from "#src/capabilities/enforcement/application/work-files.ts";
import { CHECK_RULES, RULES_VERSION } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import {
  type CheckDiagnostic,
  type CheckVerdict,
  stateOfDiagnostics,
} from "#src/capabilities/enforcement/domain/verdict.ts";
import { GIT } from "#src/shared/git.ts";

/** The rules and the compiler that judged. */
export const CHECKER_VERSION = `${RULES_VERSION}+typescript-${COMPILER_VERSION}`;

export interface ConductorCheckOptions {
  /**
   * The commit to check. Without one, HEAD is checked and the working tree
   * must match it.
   */
  readonly ref?: string | null;
  /** Answers from earlier checks. Without it everything is judged from zero, which is what decides a merge. */
  readonly memory?: CheckMemory | null;
  /** Judge what lies in the folder now, instead of a commit. */
  readonly isWork?: boolean;
  /** Where the work began: tests that were there and are gone are findings then. */
  readonly base?: string | null;
}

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

type Inspection = Pick<CheckVerdict, "treeHash" | "diagnostics" | "scope" | "firstFix">;

function inspect(targetRoot: string, options: ConductorCheckOptions): Inspection {
  const { ref = null, memory = null, base = null } = options;
  const tree = readTargetTree(targetRoot, ref);
  try {
    const { treeHash, checkRoot, files } = tree;
    if (checkRoot === null) return { treeHash, diagnostics: tree.diagnostics };
    return withCompiler(checkRoot, (compiler) => {
      const head = ref ?? "HEAD";
      const sinceBase =
        base === null
          ? []
          : [...removedTestFindings(compiler, targetRoot, base, head), ...gateFindings(targetRoot, base, head)];
      const found = [...tree.diagnostics, ...scanSecrets(checkRoot, files), ...sinceBase];
      // Without its packages nearly every line looks wrong, and the one thing to do would be lost among them.
      if (!tree.hasPackages) return { treeHash, diagnostics: withCodeLines(checkRoot, found) };
      const session = new CheckSession(checkRoot, memory, compiler);
      session.open(files, tree.sourceFiles);
      const report = session.judge();
      const diagnostics = [...found, ...report.diagnostics];
      return { ...report, treeHash, diagnostics: withCodeLines(checkRoot, diagnostics) };
    });
  } finally {
    releaseTargetTree(tree);
  }
}

/** Judges the project as it lies in its folder, saved or not. It is for whoever is still at work: a commit is judged as a commit. */
function inspectWork(root: string, memory: CheckMemory | null): Inspection {
  const work = readWorkFiles(root);
  if (!work) return inspect(root, { memory });
  if (work.sourceFiles.length === 0) return { treeHash: null, diagnostics: work.diagnostics };
  if (!work.hasPackages) {
    const found = [...work.diagnostics, ...scanSecrets(root, work.files)];
    return { treeHash: null, diagnostics: withCodeLines(root, found) };
  }
  const report = withCompiler(root, (compiler) => {
    const session = new CheckSession(root, memory, compiler);
    session.open(work.files, work.sourceFiles);
    return session.judge();
  });
  return {
    ...report,
    treeHash: null,
    diagnostics: withCodeLines(root, [...work.diagnostics, ...scanSecrets(root, work.files), ...report.diagnostics]),
  };
}

function removedTestFindings(compiler: Compiler, root: string, base: string, head: string): CheckDiagnostic[] {
  const { id, message, fixRecipe } = CHECK_RULES.removedTest;
  const start = Bun.spawnSync([...GIT, "-C", root, "merge-base", base, head], { stdout: "pipe", stderr: "ignore" });
  if (start.exitCode !== 0) throw new Error(`${base} and ${head} have no commit in common`);
  const request = { cwd: root, base: start.stdout.toString().trim(), head };
  return findRemovedTests(compiler, request).map(({ path, titles }) => ({
    ruleId: id,
    file: path,
    line: 1,
    column: 1,
    message: `${message}: ${titles.map((title) => `"${title}"`).join(", ")}`,
    fixRecipe,
  }));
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
    inspection = options.isWork ? inspectWork(targetRoot, options.memory ?? null) : inspect(targetRoot, options);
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
