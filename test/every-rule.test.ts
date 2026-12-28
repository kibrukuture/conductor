import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHECK_RULES,
  type CheckDiagnostic,
  findMissingEntry,
  PROJECT_RULES,
  proveTests,
  runConductorCheck,
  runProjectTests,
  type SOURCE_RULES,
  stateOfDiagnostics,
} from "#src/capabilities/enforcement/index.ts";
import { CLEAN_SOURCE, fixtureRepo, git, projectFolder } from "#test/enforcement-fixtures.ts";

type OtherRule = Exclude<keyof typeof CHECK_RULES, keyof typeof SOURCE_RULES>;

/** A project that breaks one rule: its files, or how to make it and what to ask. */
type Cheat = Readonly<Record<string, string>> | (() => CheckDiagnostic[] | Promise<CheckDiagnostic[]>);

const RUN = "export async function run(): Promise<number> { return 1; }\n";

async function testFinding(files: Readonly<Record<string, string>>): Promise<CheckDiagnostic[]> {
  const root = fixtureRepo({ "src/a.ts": CLEAN_SOURCE, ...files });
  const finding = await runProjectTests(root, "HEAD");
  rmSync(root, { recursive: true, force: true });
  return finding ? [finding] : [];
}

/**
 * One refused project for every rule that the rule itself does not show. A new
 * rule without one does not compile: nobody would notice if it stopped working.
 */
const CHEATS: Readonly<Record<OtherRule, Cheat>> = {
  anyLeak: { "src/a.ts": 'export const port: number = JSON.parse("3");\n' },
  forgottenPromise: { "src/a.ts": `${RUN}export function start(): void { run(); }\n` },
  numberCondition: { "src/a.ts": "export function size(a: number): number { return a || 5; }\n" },
  changedInput: { "src/a.ts": "export function add(a: string[]): void { a.push('x'); }\n" },
  objectText: { "src/a.ts": "export function show(a: { id: number }): string { return `order ${a}`; }\n" },
  openSwitch: {
    "src/a.ts":
      "export function price(a: 's' | 'm'): number { let sum = 0; switch (a) { case 's': sum = 1; } return sum; }\n",
  },
  testWithoutComparison: {
    "src/a.ts": CLEAN_SOURCE,
    "test/a.test.ts":
      'import { test } from "bun:test";\nimport { portOf } from "#src/a.ts";\ntest("port", () => { portOf({ port: 1 }); });\n',
    "package.json": JSON.stringify({ name: "x", imports: { "#src/*": "./src/*" } }),
  },
  typeError: { "src/a.ts": 'export const port: number = "three";\n' },
  unsupportedFile: { "src/a.ts": CLEAN_SOURCE, "src/b.js": "export const b = 1;\n" },
  noSourceFiles: { "README.md": "# nothing\n" },
  packagesMissing: {
    "src/a.ts": CLEAN_SOURCE,
    "package.json": JSON.stringify({ name: "x", dependencies: { units: "file:./nowhere" } }),
  },
  secret: {
    "src/a.ts": CLEAN_SOURCE,
    "notes/setup.txt": `key: ${["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("-")}\n`,
  },
  brokenOwnRule: {
    "src/a.ts": CLEAN_SOURCE,
    "conductor.rules.json": JSON.stringify({
      rules: [
        {
          id: "OWN-NEVER",
          message: "this one never catches anything",
          fix: "nothing to do about it",
          patterns: ["neverWritten()"],
          bad: ["alsoNotCaught();"],
          good: ["fine();"],
        },
      ],
    }),
  },
  removedTest: () => {
    const path = "test/a.test.ts";
    const root = fixtureRepo({
      "package.json": JSON.stringify({ name: "x", imports: { "#src/*": "./src/*" } }),
      "src/a.ts": CLEAN_SOURCE,
      [path]:
        'import { expect, test } from "bun:test";\nimport { portOf } from "#src/a.ts";\ntest("port", () => { expect(portOf({ port: 1 })).toBe(1); });\n',
    });
    const base = git(root, ["rev-parse", "HEAD"]);
    rmSync(join(root, path));
    git(root, ["commit", "-q", "-a", "-m", "without its test"]);
    return [...runConductorCheck(root, { ref: "HEAD", base }).diagnostics];
  },
  gateChanged: () => {
    const workflow = ".github/workflows/conductor.yml";
    const root = fixtureRepo({ "src/a.ts": CLEAN_SOURCE, [workflow]: "on: push\n" });
    git(root, ["rm", "-q", workflow]);
    git(root, ["commit", "-q", "-m", "without it"]);
    return [...runConductorCheck(root, { ref: "HEAD", base: "HEAD~1" }).diagnostics];
  },
  blindTest: async () => {
    const root = fixtureRepo({
      "package.json": JSON.stringify({ name: "x", type: "module", imports: { "#src/*": "./src/*" } }),
      "src/a.ts": "export const isAdult = (age: number): boolean => age >= 18;\n",
      "test/a.test.ts":
        'import { expect, test } from "bun:test";\nimport { isAdult } from "#src/a.ts";\ntest("grown up", () => { expect(isAdult(40)).toBe(true); });\n',
    });
    return [...(await proveTests(root, { ref: "HEAD", base: null, limit: 20 })).findings];
  },
  dirtyTree: () => {
    const root = fixtureRepo({ "src/a.ts": CLEAN_SOURCE });
    writeFileSync(join(root, "src/later.ts"), "export const later = 1;\n");
    return [...runConductorCheck(root).diagnostics];
  },
  notARepository: () => [...runConductorCheck(projectFolder()).diagnostics],
  noCommit: () => {
    const root = projectFolder();
    git(root, ["init", "-q"]);
    return [...runConductorCheck(root).diagnostics];
  },
  testsFailed: () =>
    testFinding({
      "test/a.test.ts": 'import { expect, test } from "bun:test";\ntest("adds", () => { expect(1 + 1).toBe(3); });\n',
    }),
  noTests: () => testFinding({ "package.json": JSON.stringify({ name: "x", scripts: { test: "true" } }) }),
  noEntry: () => {
    const root = fixtureRepo({ "src/a.ts": CLEAN_SOURCE, "package.json": JSON.stringify({ name: "x" }) });
    const finding = findMissingEntry(root, "HEAD", null);
    return finding ? [finding] : [];
  },
  checkerFailed: () => {
    const root = fixtureRepo({ "src/a.ts": CLEAN_SOURCE });
    const temp = process.env["TMPDIR"];
    process.env["TMPDIR"] = join(root, "no-such-folder");
    try {
      return [...runConductorCheck(root).diagnostics];
    } finally {
      process.env["TMPDIR"] = temp;
    }
  },
};

async function findingsOf(cheat: Cheat): Promise<CheckDiagnostic[]> {
  if (typeof cheat === "function") return cheat();
  const root = fixtureRepo(cheat);
  return [...runConductorCheck(root).diagnostics];
}

describe("no rule can stop working unseen", () => {
  for (const [name, cheat] of Object.entries(CHEATS)) {
    test(`${name}: its project is refused, and only this rule refuses it`, async () => {
      const findings = await findingsOf(cheat);
      const rule = Object.entries(CHECK_RULES).find(([key]) => key === name)?.[1];
      const own = findings.filter((finding) => rule && finding.ruleId.startsWith(rule.id));
      expect(stateOfDiagnostics(findings)).not.toBe("compliant");
      expect(own.length).toBeGreaterThan(0);
      // With the rule switched off, nothing would be left to refuse it.
      expect(findings.filter((finding) => !own.includes(finding))).toEqual([]);
    });
  }

  test("no two rules share an id", () => {
    const ids = [...Object.values(CHECK_RULES), ...Object.values(PROJECT_RULES)].map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
