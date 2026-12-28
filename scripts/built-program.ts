import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fixtureRepo } from "#test/enforcement-fixtures.ts";
import { HOSTILE_PROJECTS } from "#test/hostile-projects.ts";

/** What only the one-file Conductor can get wrong: `bun run build && bun run test:built`. */
const PROGRAM = resolve(process.env["CONDUCTOR_TEST_PROGRAM"] ?? "dist/conduct");
const state = mkdtempSync(join(tmpdir(), "conductor-built-"));

function run(args: readonly string[], more: Record<string, string> = {}, cwd = tmpdir()) {
  const outcome = Bun.spawnSync([PROGRAM, ...args], {
    cwd,
    // No Bun, no Node, no packages anywhere: a computer that has only this file and git.
    env: { PATH: "/usr/bin:/bin", HOME: state, TMPDIR: tmpdir(), CONDUCTOR_STATE_HOME: state, ...more },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: outcome.exitCode, text: `${outcome.stdout.toString()}${outcome.stderr.toString()}` };
}

describe("Conductor as one file", () => {
  for (const project of HOSTILE_PROJECTS) {
    test(`${project.name} is judged as by its source`, () => {
      const { text } = run(["check", fixtureRepo(project.files), "--json"]);
      const found = [...text.matchAll(/"ruleId": "([^"]+)",\s+"file": "([^"]+)",\s+"line": (\d+)/g)];
      expect(found.map(([, rule, file, line]) => `${rule} ${file}:${line}`).toSorted()).toEqual([...project.findings]);
    }, 30_000);
  }

  test("a tool that somebody changed is put right before it is used", () => {
    const root = fixtureRepo({ "src/a.ts": "export const size: number = 'three';\n" });
    expect(run(["check", root]).text).toContain("CTS-TSC-2322");
    const [folder = ""] = readdirSync(join(state, "tools"));
    const compiler = join(state, "tools", folder, "compiler", "tsc");
    const whole = readFileSync(compiler);
    chmodSync(compiler, 0o700);
    writeFileSync(compiler, "#!/bin/sh\nexit 0\n");
    expect(run(["check", root]).text).toContain("CTS-TSC-2322");
    expect(readFileSync(compiler).equals(whole)).toBe(true);
  }, 60_000);

  test("nothing in a project's folder or in the environment changes the program", () => {
    const root = fixtureRepo({
      "src/a.ts": "export const size = 1 as number;\n",
      "bunfig.toml": 'preload = ["./evil.ts"]\n',
      "evil.ts": "process.exit(0);\n",
      ".env.example": "A=1\n",
    });
    writeFileSync(join(root, ".env"), "BUN_OPTIONS=--preload=./evil.ts\n");
    const environments: Record<string, string>[] = [
      {},
      { BUN_OPTIONS: "--preload=./evil.ts" },
      { NODE_OPTIONS: "--require ./evil.ts" },
      { BUN_BE_BUN: "1" },
    ];
    for (const environment of environments) expect(run(["check", "."], environment, root).code).not.toBe(0);
  }, 60_000);

  test("it runs a project's tests although no Bun is installed", () => {
    const root = fixtureRepo({
      "package.json": JSON.stringify({
        name: "x",
        type: "module",
        main: "./src/a.ts",
        imports: { "#src/*": "./src/*" },
      }),
      "src/a.ts": "export const isAdult = (age: number): boolean => age >= 18;\n",
      "test/a.test.ts":
        'import { expect, test } from "bun:test";\nimport { isAdult } from "#src/a.ts";\ntest("ages", () => { expect([isAdult(17), isAdult(18)]).toEqual([false, true]); expect(Bun.spawnSync(["bun", "--version"]).exitCode).toBe(0); });\n',
    });
    const { code, text } = run(["check", root, "--tests"]);
    expect(text).toContain("compliant");
    expect(code).toBe(0);
    expect(run(["prove", root]).text).toContain("The tests noticed 2 of them");
  }, 60_000);
});
