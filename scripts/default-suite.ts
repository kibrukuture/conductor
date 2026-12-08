import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The default suite is unit and integration only. This check refuses a test
 * that drives a real browser or CUA surface without the on-demand gate, then
 * runs the suite with a two-minute ceiling.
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
const SUITE_LIMIT_MS = 120_000;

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

async function runSuite(root: string): Promise<number> {
  const startedAt = performance.now();
  const child = Bun.spawn(["bun", "test", "--parallel=1"], {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, CONDUCTOR_BROWSER_PROOF: "0" },
  });
  let hasTimedOut = false;
  const timer = setTimeout(() => {
    hasTimedOut = true;
    child.kill();
  }, SUITE_LIMIT_MS);
  const exitCode = await child.exited;
  clearTimeout(timer);
  const durationMs = Math.round(performance.now() - startedAt);
  if (hasTimedOut) {
    console.error(`default suite failed: exceeded ${SUITE_LIMIT_MS} ms`);
    return 1;
  }
  if (exitCode !== 0) {
    console.error(`default suite failed: exit ${exitCode}`);
    return 1;
  }
  console.log(`default suite passed in ${durationMs} ms (limit ${SUITE_LIMIT_MS} ms)`);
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

  const findings = findUngatedProofTests(readTestSources(root));
  if (findings.length > 0) {
    console.error(`refused ungated proof tests: ${findings.join(", ")}`);
    return 1;
  }
  return runSuite(root);
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
