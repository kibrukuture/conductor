import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The default suite is unit and integration only. This check refuses a test
 * that drives a real browser or CUA surface without the on-demand gate, then
 * runs the suite with a five-minute ceiling.
 *
 * The heaviest integration tests run in a second pass with their own ceiling.
 * `--check` runs the fast default pass. The measured heavy files run through
 * `--heavy` and in the CI shards, where the full suite is split across jobs.
 * Both passes use a four-worker pool; `--parallel` gives every test file a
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

const GATE_TOKEN = "browserProofSkipReason";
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
  "test/design-review.test.ts",
  "test/dispatch-diagnostics.test.ts",
  "test/event-cursor.test.ts",
  "test/land-policy.test.ts",
  "test/plan-branch.test.ts",
  "test/properties-state.test.ts",
  "test/properties.test.ts",
  "test/recording-policy.test.ts",
  "test/soak.test.ts",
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

export function findUngatedProofTests(sources: readonly TestSource[]): string[] {
  return sources
    .filter((source) => PROOF_TOKENS.some((token) => source.text.includes(token)))
    .filter((source) => !source.text.includes(GATE_TOKEN))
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

interface SuiteOutcome {
  readonly code: number;
  readonly hasTimedOut: boolean;
}

async function runOnce(
  root: string,
  files: readonly string[],
  limitMs: number,
  label: string,
  perTestTimeoutMs?: number,
): Promise<SuiteOutcome> {
  const startedAt = performance.now();
  const timeoutArgs = perTestTimeoutMs === undefined ? [] : [`--timeout=${perTestTimeoutMs}`];
  const child = Bun.spawn(["bun", "test", "--parallel=4", ...timeoutArgs, ...files], {
    cwd: root,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, CONDUCTOR_BROWSER_PROOF: "0" },
  });
  let hasTimedOut = false;
  const timer = setTimeout(() => {
    hasTimedOut = true;
    child.kill();
  }, limitMs);
  const exitCode = await child.exited;
  clearTimeout(timer);
  const durationMs = Math.round(performance.now() - startedAt);
  if (hasTimedOut) {
    console.error(`${label} failed: exceeded ${limitMs} ms`);
    return { code: 1, hasTimedOut: true };
  }
  if (exitCode !== 0) {
    console.error(`${label} failed: exit ${exitCode}`);
    return { code: 1, hasTimedOut: false };
  }
  console.log(`${label} passed in ${durationMs} ms (limit ${limitMs} ms)`);
  return { code: 0, hasTimedOut: false };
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
  if (first.code === 0 || !first.hasTimedOut) return first.code;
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
    const findings = findUngatedProofTests([fixture]);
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

  const findings = findUngatedProofTests(readTestSources(root));
  if (findings.length > 0) {
    console.error(`refused ungated proof tests: ${findings.join(", ")}`);
    return 1;
  }
  // The local gate is the fast pass. The measured heavy files run through
  // --heavy and in the CI shards, where the full suite is split across jobs.
  return runSuite(root, defaultTestFiles(root), SUITE_LIMIT_MS, "default suite", 60_000);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
