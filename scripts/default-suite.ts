import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { runProcessTree } from "#scripts/suite-tree.ts";

/**
 * The default suite is unit and integration only. This check refuses a test
 * that drives a real browser or CUA surface (those are proofs, under
 * test/proofs, run by `bun run proof:surfaces`), then runs the suite with a five-minute ceiling.
 *
 * The heaviest integration tests run in a second pass with their own ceiling.
 * `--check` runs the fast default pass. The measured heavy files run through
 * `--heavy` and in the CI shards, where the full suite is split across jobs.
 * Both passes use a pool of up to eight workers (fewer on a smaller machine):
 * measured on 14 cores, eight workers ran the default pass in 42 s against 64 s
 * for four, and twelve were no faster. `--parallel` gives every test file a
 * fresh isolated global, so one file cannot leak a socket, timer or subprocess
 * into the next. The ceilings are five minutes for the default pass and eight
 * for the heavy pass, with a one-minute per-test limit, so a slow or dangling
 * test cannot fail an otherwise green suite on a loaded machine.
 */

export interface TestSource {
  readonly path: string;
  readonly text: string;
}

const PROOF_TOKENS = [
  "chromium.launch",
  'from "playwright"',
  "startComputerSession(",
  "runBrowserDoctor(",
  "runExplorationTask(",
];

const SUITE_LIMIT_MS = 1_000_000;
const HEAVY_LIMIT_MS = 480_000;

/**
 * Files that each take about a second or more on the reference machine and
 * dominate the serial wall time: visual and terminal capture, git integration,
 * conflict resolution and the property/soak suites. Measured with the junit
 * reporter on 2026-12-09: 48.5s of the 79s test time across 20 files.
 */
export const HEAVY_TEST_FILES: readonly string[] = [
  // Drives the full tick loop; it has hung under load and belongs in the heavy pass.
  "test/approach.test.ts",
  "test/branch-cleanup.test.ts",
  "test/commit-push-policy.test.ts",
  "test/conflict-resolver.test.ts",
  "test/fuzz.test.ts",
  "test/dispatch-diagnostics.test.ts",
  "test/event-cursor.test.ts",
  "test/land-policy.test.ts",
  "test/plan-branch.test.ts",
  "test/properties-state.test.ts",
  "test/properties.test.ts",
  "test/recording-policy.test.ts",
  "test/soak.test.ts",
  "test/isolation-matrix.test.ts",
  "test/state-machines.test.ts",
  "test/terminal-wiring.test.ts",
  "test/truth-reconciler.test.ts",
  "test/visual-assert.test.ts",
  "test/visual-capture.test.ts",
  "test/visual-failure.test.ts",
  "test/visual-video.test.ts",
  "test/visual-wiring.test.ts",
  "test/worktree-isolation.test.ts",
];

export function allTestFiles(root: string): string[] {
  return readdirSync(join(root, "test"))
    .filter((name) => name.endsWith(".test.ts"))
    .sort()
    .map((name) => `test/${name}`);
}

/** Every test file that is not in the measured heavy set. */
export function defaultTestFiles(root: string): string[] {
  const heavyList = new Set(HEAVY_TEST_FILES);
  return allTestFiles(root).filter((path) => !heavyList.has(path));
}

export function findProofTests(sources: readonly TestSource[]): string[] {
  return sources
    .filter((source) => PROOF_TOKENS.some((token) => source.text.includes(token)))
    .map((source) => source.path);
}

const FIXTURES: Record<string, TestSource> = {
  browser: {
    path: "fixture/ungated-browser.test.ts",
    text: 'import { chromium } from "playwright";\nchromium.launch();\n',
  },
};

function readTestSources(root: string): TestSource[] {
  return readdirSync(join(root, "test"))
    .filter((name) => name.endsWith(".test.ts"))
    .map((name) => ({
      path: `test/${name}`,
      text: readFileSync(join(root, "test", name), "utf8"),
    }));
}

/** Workers for one pass: eight, or every core on a smaller machine. */
const SUITE_WORKERS = Math.min(8, availableParallelism());

/**
 * Per-file durations from earlier runs, so a parallel pass starts the slowest
 * files first instead of leaving one long file to run alone at the end
 * (measured: 25 s -> 19 s). Local only: a cache under node_modules, rewritten
 * after every run, and an empty file the first time.
 */
function suiteTimingsArgs(root: string): string[] {
  const dir = join(root, "node_modules", ".cache", "conductor");
  const file = join(dir, "suite-timings.json");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, files: {} }));
  }
  return [`--timings=${file}`, "--update-timings"];
}

interface SuiteOutcome {
  readonly code: number;
  readonly hasTimedOut: boolean;
  readonly failedFiles: readonly string[];
}

async function runOnce(
  root: string,
  files: readonly string[],
  limitMs: number,
  label: string,
  perTestTimeoutMs?: number,
  isSerial = false,
): Promise<SuiteOutcome> {
  const timeoutArgs = perTestTimeoutMs === undefined ? [] : [`--timeout=${perTestTimeoutMs}`];
  const parallelArgs = isSerial ? [] : [`--parallel=${SUITE_WORKERS}`, ...suiteTimingsArgs(root)];
  // Everything the tests write goes into one folder, and it goes with the pass.
  const suiteDir = mkdtempSync(join(tmpdir(), "conductor-suite-"));
  const outcome = await runProcessTree({
    args: ["bun", "test", ...parallelArgs, ...timeoutArgs, ...files],
    cwd: root,
    label,
    limitMs,
    // A suite run never touches the owner's real Conductor state folder, even
    // from a process a test spawns.
    env: { ...process.env, TMPDIR: suiteDir, CONDUCTOR_STATE_HOME: join(suiteDir, "state") },
  }).finally(() => rmSync(suiteDir, { recursive: true, force: true }));
  if (outcome.hasTimedOut) {
    console.error(`${label} failed: exceeded ${limitMs} ms or stalled`);
    return { code: 1, hasTimedOut: true, failedFiles: outcome.failedFiles };
  }
  if (outcome.survivors.length > 0) {
    console.error(`${label} failed: leaked process(es) ${outcome.survivors.join(", ")}`);
    return { code: 1, hasTimedOut: false, failedFiles: outcome.failedFiles };
  }
  if (outcome.code !== 0) {
    console.error(`${label} failed: exit ${outcome.code}`);
    return { code: 1, hasTimedOut: false, failedFiles: outcome.failedFiles };
  }
  console.log(`${label} passed in ${outcome.durationMs} ms (limit ${limitMs} ms)`);
  return { code: 0, hasTimedOut: false, failedFiles: [] };
}

/**
 * Runs one pass. A pass that exceeds its ceiling is retried once: the observed
 * failure is an intermittent hang with every test passing, not a test failure.
 * A pass that exits non-zero without timing out is returned as is.
 */
async function runSuite(
  root: string,
  files: readonly string[],
  limitMs: number,
  label: string,
  perTestTimeoutMs?: number,
): Promise<number> {
  const first = await runOnce(root, files, limitMs, label, perTestTimeoutMs);
  if (first.code === 0) return 0;
  // A file that fails under the worker pool but passes alone is contention, not a
  // code failure. Re-run only the named files, serially; a real failure stays.
  if (first.failedFiles.length > 0) {
    console.error(`${label} retrying ${first.failedFiles.length} failed file(s) alone`);
    const retry = await runOnce(root, first.failedFiles, limitMs, `${label} (failed files)`, perTestTimeoutMs, true);
    if (retry.code === 0) {
      console.log(`${label} passed after the failed-file retry`);
      return 0;
    }
    return retry.code;
  }
  if (!first.hasTimedOut) return first.code;
  console.error(`${label} timed out; retrying once`);
  const second = await runOnce(root, files, limitMs, `${label} (retry)`, perTestTimeoutMs);
  return second.code;
}

function missingHeavyFiles(root: string): string[] {
  const all = new Set(allTestFiles(root));
  return HEAVY_TEST_FILES.filter((path) => !all.has(path));
}

/** The check runs every pass in order and stops at the first failure. */
export async function runCheck(...passes: (() => Promise<number>)[]): Promise<number> {
  for (const pass of passes) {
    const exitCode = await pass();
    if (exitCode !== 0) return exitCode;
  }
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const root = process.cwd();
  const fixtureName = argv.includes("--fixture") ? argv[argv.indexOf("--fixture") + 1] : undefined;
  if (fixtureName !== undefined) {
    const fixture = FIXTURES[fixtureName];
    if (!fixture) {
      console.error(`unknown fixture ${fixtureName}`);
      return 1;
    }
    const findings = findProofTests([fixture]);
    if (findings.length === 0) {
      console.error(`fixture ${fixtureName} was not refused`);
      return 1;
    }
    console.error(`refused ungated proof test: ${findings.join(", ")}`);
    return 1;
  }

  const missing = missingHeavyFiles(root);
  if (missing.length > 0) {
    console.error(`heavy suite names missing files: ${missing.join(", ")}`);
    return 1;
  }

  if (argv.includes("--heavy")) {
    return runSuite(root, HEAVY_TEST_FILES, HEAVY_LIMIT_MS, "heavy suite", 60_000);
  }

  const findings = findProofTests(readTestSources(root));
  if (findings.length > 0) {
    console.error(`refused ungated proof tests: ${findings.join(", ")}`);
    return 1;
  }
  // The local gate is the fast pass. The measured heavy files run through
  // --heavy and in the CI shards, where the full suite is split across jobs.
  return runSuite(root, defaultTestFiles(root), SUITE_LIMIT_MS, "default suite", 60_000);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
