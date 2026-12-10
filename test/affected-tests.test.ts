import { describe, expect, test } from "bun:test";
import { affectedTests, describeAffected } from "#scripts/affected-tests.ts";
import { defaultTestFiles } from "#scripts/default-suite.ts";
import { runProcessTree } from "#scripts/suite-tree.ts";

const ROOT = process.cwd();

describe("affected tests", () => {
  test("a planner change selects the planner tests and not the heavy tests", () => {
    const selected = affectedTests({ root: ROOT, changed: ["src/agent/planner.ts"] });
    expect(selected).toContain("test/planner.test.ts");
    expect(selected).toContain("test/planning-reply.test.ts");
    expect(selected).not.toContain("test/approach.test.ts");
    expect(selected).not.toContain("test/soak.test.ts");
    expect(selected.length).toBeLessThan(defaultTestFiles(ROOT).length);
  });

  test("a changed test file selects itself", () => {
    expect(affectedTests({ root: ROOT, changed: ["test/planner.test.ts"] })).toEqual(["test/planner.test.ts"]);
  });

  test("an unknown change selects nothing and says so", () => {
    expect(affectedTests({ root: ROOT, changed: ["src/no-such-module.ts"] })).toEqual([]);
    expect(describeAffected(["src/no-such-module.ts"], [])).toContain("no affected tests for");
  });

  test("the command line prints the selection and exits 0", () => {
    const printed = Bun.spawnSync(
      ["bun", "run", "scripts/affected-tests.ts", "--base", "origin/master", "--changed", "src/agent/planner.ts"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(printed.exitCode).toBe(0);
    expect(printed.stdout.toString()).toContain("test/planner.test.ts");
  });

  test("an unknown change on the command line exits 0 with the reason", () => {
    const printed = Bun.spawnSync(["bun", "run", "scripts/affected-tests.ts", "--changed", "src/no-such-module.ts"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(printed.exitCode).toBe(0);
    expect(printed.stdout.toString()).toContain("no affected tests for");
  });

  test("the selected subset runs and is faster than the full default suite", async () => {
    const selected = affectedTests({ root: ROOT, changed: ["src/agent/planner.ts"] });
    const started = Date.now();
    const outcome = await runProcessTree({
      args: ["bun", "test", ...selected],
      cwd: ROOT,
      label: "affected tests",
      limitMs: 120_000,
      quiet: true,
    });
    expect(outcome.code).toBe(0);
    expect(outcome.hasTimedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(25_000);
  }, 60_000);
});
