import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readTargetTree, releaseTargetTree } from "#src/capabilities/enforcement/application/target-tree.ts";
import { CHECK_RULES, type CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { openProjectCommand } from "#src/shared/closed-box/project-command.ts";
import { withoutSecrets } from "#src/shared/secret-shapes.ts";

export interface TestFailure extends CheckDiagnostic {
  /** The names of the tests that failed, when Bun got as far as naming them. */
  readonly failedTests?: readonly string[];
  /** Every failure Bun counted, files that could not be loaded included. */
  readonly failCount?: number;
}

/** Runs the tests of one commit. Null means they ran and passed. */
export type ProjectTestRun = (targetRoot: string, ref: string) => Promise<TestFailure | null>;

const TEST_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_CHARS = 5000;

function finding(rule: CheckRule, detail: string): CheckDiagnostic {
  const { id, message, fixRecipe } = rule;
  return { ruleId: id, file: ".", line: 1, column: 1, message: `${message}: ${detail}`, fixRecipe };
}

/** How many tests really ran, from the report Bun writes; what a test prints cannot change it. */
function ranCount(reportPath: string): number {
  if (!existsSync(reportPath)) return 0;
  const head = /<testsuites\b[^>]*>/.exec(readFileSync(reportPath, "utf8"))?.[0] ?? "";
  const countOf = (name: string) => Number(new RegExp(`\\b${name}="(\\d+)"`).exec(head)?.[1] ?? 0);
  return countOf("tests") - countOf("skipped");
}

/** What failed. A test can print such lines too, and that only adds failures. */
function countFailures(output: string): Pick<TestFailure, "failedTests" | "failCount"> {
  const failedTests = [...output.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm)].map((match) => match[1] ?? "");
  const counts = [...output.matchAll(/^ *(\d+) (?:fail|errors?)$/gm)].map((match) => Number(match[1]));
  return { failedTests, failCount: Math.max(failedTests.length, ...counts) };
}

/**
 * The tests of a commit, run by Conductor itself on a fresh copy of exactly that
 * commit. A script in package.json is only a name the project chose, so it is
 * never asked; and tests that do not exist, or do not run, prove nothing.
 */
export const runProjectTests: ProjectTestRun = async (targetRoot, ref) => {
  const tree = readTargetTree(targetRoot, ref);
  try {
    if (tree.checkRoot === null) return null;
    const reportDir = join(tree.checkRoot, ".conductor");
    mkdirSync(reportDir, { recursive: true });
    const reportPath = join(reportDir, "tests.xml");
    const testCommand = openProjectCommand({
      args: [process.execPath, "test", "--reporter=junit", `--reporter-outfile=${reportPath}`],
      rootPath: tree.checkRoot,
    });
    try {
      const child = Bun.spawn(testCommand.args, {
        cwd: tree.checkRoot,
        env: testCommand.env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: TEST_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const fullOutput = `${stdout}\n${stderr}`.trim();
      const output = withoutSecrets(fullOutput).slice(-OUTPUT_CHARS);
      if (child.signalCode !== null)
        return finding(CHECK_RULES.testsFailed, `they were stopped after 10 minutes\n${output}`);
      if (ranCount(reportPath) === 0) return finding(CHECK_RULES.noTests, output);
      if (exitCode === 0) return null;
      return { ...finding(CHECK_RULES.testsFailed, output), ...countFailures(fullOutput) };
    } finally {
      testCommand.close();
    }
  } finally {
    releaseTargetTree(tree);
  }
};
