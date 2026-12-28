import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { type CodeChange, listCodeChanges } from "#src/capabilities/enforcement/application/code-changes.ts";
import { withCodeLines } from "#src/capabilities/enforcement/application/code-lines.ts";
import { type Compiler, withCompiler } from "#src/capabilities/enforcement/application/compiler.ts";
import { reachOf } from "#src/capabilities/enforcement/application/file-reach.ts";
import { readApps } from "#src/capabilities/enforcement/application/project-apps.ts";
import {
  readTargetTree,
  releaseTargetTree,
  type TargetTree,
} from "#src/capabilities/enforcement/application/target-tree.ts";
import { TEST_PATH } from "#src/capabilities/enforcement/application/trap-rules.ts";
import { openApp } from "#src/capabilities/enforcement/application/type-check.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { openProjectCommand } from "#src/shared/closed-box/project-command.ts";
import { ConductorError } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";

/**
 * A test can look right and guard nothing. So the code is broken on purpose, one
 * small change at a time, and the tests that reach it are run. When they still
 * pass, they do not notice that the program does something else now.
 */
export interface TestProof {
  readonly triedCount: number;
  readonly noticedCount: number;
  /** Changes no test noticed, as findings. */
  readonly findings: readonly CheckDiagnostic[];
  /** Files that no test reaches, so nothing in them could be tried. */
  readonly untestedFiles: readonly string[];
  /** Changes left out because there were more than the limit. */
  readonly skippedCount: number;
}

export interface TestProofOptions {
  readonly ref: string;
  /** Only what changed since this commit is tried. Without it, everything is. */
  readonly base: string | null;
  readonly limit: number;
  /** No new trial starts after this long. */
  readonly budgetMs?: number;
}

interface Trial {
  readonly file: string;
  readonly change: CodeChange;
  readonly testFiles: readonly string[];
}

const TRIAL_TIMEOUT_MS = 60_000;
const TEST_FILE = /[._](?:test|spec)\.tsx?$/;

/** The lines of each file that `base` did not have. */
function changedLines(root: string, base: string, head: string): Map<string, Set<number>> {
  const diff = Bun.spawnSync(
    [...GIT, "-C", root, "diff", "--no-color", "--no-renames", "--unified=0", `${base}...${head}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (diff.exitCode !== 0) throw new ConductorError("invalid_input", diff.stderr.toString().trim());
  const lines = new Map<string, Set<number>>();
  let file = "";
  for (const text of diff.stdout.toString().split("\n")) {
    if (text.startsWith("+++ b/")) file = text.slice(6);
    const place = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (!place) continue;
    const start = Number(place[1]);
    const count = Number(place[2] ?? 1);
    const known = lines.get(file) ?? new Set<number>();
    for (let offset = 0; offset < count; offset += 1) known.add(start + offset);
    lines.set(file, known);
  }
  return lines;
}

async function testsPass(folder: string, testFiles: readonly string[]): Promise<boolean> {
  const command = openProjectCommand({
    args: [process.execPath, "test", "--bail", ...testFiles.map((file) => `./${file}`)],
    rootPath: folder,
  });
  try {
    const child = Bun.spawn(command.args, {
      cwd: folder,
      env: command.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: TRIAL_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    return (await child.exited) === 0;
  } finally {
    command.close();
  }
}

/** Evenly over the whole list, so a limit does not leave the last files out. */
function pickEvenly<T>(entries: readonly T[], limit: number): T[] {
  if (entries.length <= limit) return [...entries];
  return Array.from({ length: limit }, (_, index) => entries[Math.floor((index * entries.length) / limit)]).filter(
    (entry) => entry !== undefined,
  );
}

function findingOf({ file, change }: Trial): CheckDiagnostic {
  const { id, message, fixRecipe } = CHECK_RULES.blindTest;
  return {
    ruleId: id,
    file,
    line: change.line,
    column: 1,
    message: `${message}: \`${change.before}\` was turned into \`${change.after}\``,
    fixRecipe,
  };
}

interface TrialOutcome {
  readonly trial: Trial;
  readonly isNoticed: boolean;
}

/** Tries the trials of one folder one after the other; the file is put back after each. */
async function runTrials(folder: string, trials: Iterator<Trial>, endsAt: number): Promise<TrialOutcome[]> {
  const outcomes: TrialOutcome[] = [];
  while (performance.now() < endsAt) {
    const next = trials.next();
    if (next.done) break;
    const trial = next.value;
    const path = join(folder, trial.file);
    const text = readFileSync(path, "utf8");
    const { start, end, after } = trial.change;
    writeFileSync(path, `${text.slice(0, start)}${after}${text.slice(end)}`);
    outcomes.push({ trial, isNoticed: !(await testsPass(folder, trial.testFiles)) });
    writeFileSync(path, text);
  }
  return outcomes;
}

/** What can be tried: every small change, with the tests that reach its file. */
function listTrials(
  compiler: Compiler,
  folder: string,
  { files, sourceFiles }: Pick<TargetTree, "files" | "sourceFiles">,
  lines: ReadonlyMap<string, ReadonlySet<number>> | null,
): { readonly trials: readonly Trial[]; readonly untestedFiles: readonly string[] } {
  const trials: Trial[] = [];
  const untestedFiles: string[] = [];
  for (const app of readApps(folder, sourceFiles, files)) {
    const { program } = openApp(compiler, folder, app);
    const testFiles = app.sourceFiles.filter((file) => TEST_FILE.test(file));
    const reaches = testFiles.map((file) => ({ file, reach: new Set(reachOf(file, program.targetsByFile)) }));
    for (const file of app.sourceFiles) {
      const source = program.sources.get(file);
      if (!source || TEST_PATH.test(file) || (lines && !lines.has(file))) continue;
      const changes = listCodeChanges(source, lines?.get(file) ?? null);
      const reaching = reaches.filter(({ reach }) => reach.has(file)).map((entry) => entry.file);
      if (changes.length > 0 && reaching.length === 0) untestedFiles.push(file);
      if (reaching.length > 0) trials.push(...changes.map((change) => ({ file, change, testFiles: reaching })));
    }
  }
  return { trials, untestedFiles };
}

export async function proveTests(targetRoot: string, options: TestProofOptions): Promise<TestProof> {
  const tree = readTargetTree(targetRoot, options.ref);
  const folder = tree.checkRoot;
  if (!folder) throw new ConductorError("invalid_input", tree.diagnostics[0]?.message ?? "there is nothing to try");
  const copies: string[] = [];
  try {
    const lines = options.base === null ? null : changedLines(tree.root, options.base, options.ref);
    const { trials, untestedFiles } = withCompiler(folder, (compiler) => listTrials(compiler, folder, tree, lines));
    const picked = pickEvenly(trials, options.limit);
    const usedTests = [...new Set(picked.flatMap((trial) => trial.testFiles))];
    if (usedTests.length > 0 && !(await testsPass(folder, usedTests))) {
      throw new ConductorError("conflict", "the tests do not pass as they are, so nothing can be learned from them");
    }
    const workerCount = Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)), picked.length);
    for (let index = 0; index < workerCount; index += 1) {
      const copy = realpathSync(mkdtempSync(join(tmpdir(), "conductor-prove-")));
      cpSync(folder, copy, { recursive: true, verbatimSymlinks: true });
      copies.push(copy);
    }
    // One list for all folders: whichever is free takes the next trial.
    const waiting = picked.values();
    const endsAt = performance.now() + (options.budgetMs ?? Number.POSITIVE_INFINITY);
    const outcomes = (await Promise.all(copies.map((copy) => runTrials(copy, waiting, endsAt)))).flat();
    const missed = outcomes.filter((outcome) => !outcome.isNoticed).map((outcome) => outcome.trial);
    return {
      triedCount: outcomes.length,
      noticedCount: outcomes.length - missed.length,
      findings: withCodeLines(
        folder,
        missed.map(findingOf).toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
      ),
      untestedFiles,
      skippedCount: trials.length - outcomes.length,
    };
  } finally {
    for (const copy of copies) rmSync(copy, { recursive: true, force: true });
    releaseTargetTree(tree);
  }
}
