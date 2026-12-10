/** Entry point for the 2000-case reaper and replay harness. */
const args = Bun.argv.slice(2);
const caseIndex = args.includes("--case") ? args[args.indexOf("--case") + 1] : undefined;
const outcome = Bun.spawnSync(["bun", "test", "test/reaper-stress.test.ts"], {
  cwd: process.cwd(),
  stdout: "inherit",
  stderr: "inherit",
  env: {
    ...process.env,
    CONDUCTOR_STRESS: "1",
    ...(caseIndex === undefined ? {} : { CONDUCTOR_STRESS_CASE: caseIndex }),
  },
});
process.exit(outcome.exitCode ?? 1);
