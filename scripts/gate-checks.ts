/**
 * The static gate checks, run at the same time. Each check only reads the
 * repository, so none depends on another; running them one after another only
 * added their times together. Every check still runs to the end, each one's
 * output is printed whole and in a fixed order, and the gate fails when any
 * check fails.
 */

/** The checks, in the order their output is printed. */
export const GATE_CHECKS: readonly (readonly string[])[] = [
  ["bun", "run", "lint:conductor-check"],
  ["bunx", "biome", "check", "."],
];

interface CheckResult {
  readonly command: string;
  readonly code: number;
  readonly output: string;
  readonly durationMs: number;
}

async function runCheck(args: readonly string[]): Promise<CheckResult> {
  const startedAt = performance.now();
  const child = Bun.spawn([...args], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return {
    command: args.join(" "),
    code,
    output: `${stdout}${stderr}`,
    durationMs: Math.round(performance.now() - startedAt),
  };
}

async function main(): Promise<number> {
  const startedAt = performance.now();
  const finishedChecks = await Promise.all(GATE_CHECKS.map(runCheck));
  for (const finishedCheck of finishedChecks) {
    console.log(`\n$ ${finishedCheck.command}  (${finishedCheck.durationMs} ms, exit ${finishedCheck.code})`);
    if (finishedCheck.output.length > 0) process.stdout.write(finishedCheck.output);
  }
  const failed = finishedChecks.filter((result) => result.code !== 0);
  const totalMs = Math.round(performance.now() - startedAt);
  if (failed.length > 0) {
    console.error(`\ngate checks failed in ${totalMs} ms: ${failed.map((result) => result.command).join(", ")}`);
    return 1;
  }
  console.log(`\ngate checks passed: ${finishedChecks.length} checks in ${totalMs} ms`);
  return 0;
}

if (import.meta.main) process.exit(await main());
