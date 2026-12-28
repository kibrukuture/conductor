import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckVerdict, runConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { CLEAN_SOURCE, commitAll, fixtureRepo, git, scanSyntax, writeFiles } from "#test/enforcement-fixtures.ts";

/** Each finding as "RULE file:line:col", so a test can name the exact site. */
function sitesOf(verdict: CheckVerdict): string[] {
  return verdict.diagnostics.map(
    (diagnostic) => `${diagnostic.ruleId} ${diagnostic.file}:${diagnostic.line}:${diagnostic.column}`,
  );
}

/** Each finding as "RULE file". */
function filesOf(verdict: CheckVerdict): string[] {
  return verdict.diagnostics.map((diagnostic) => `${diagnostic.ruleId} ${diagnostic.file}`);
}

function rulesOf(verdict: CheckVerdict): string[] {
  return [...new Set(verdict.diagnostics.map((diagnostic) => diagnostic.ruleId))].sort();
}

function syntaxRules(source: string, file = "src/probe.ts"): string[] {
  return scanSyntax(source, file).map((diagnostic) => diagnostic.ruleId);
}

describe("the Conductor check on fixture repositories", () => {
  test("clean code is compliant and bound to the committed tree", () => {
    const root = fixtureRepo({ "src/settings.ts": CLEAN_SOURCE });
    const verdict = runConductorCheck(root);
    expect(verdict.diagnostics).toEqual([]);
    expect(verdict.state).toBe("compliant");
    expect(verdict.treeHash).toBe(git(root, ["rev-parse", "HEAD^{tree}"]));
  });

  test("an `as` cast in a folder no gate lists is still found", () => {
    const root = fixtureRepo({ "lib/settings.ts": "export const port = JSON.parse('3') as number;\n" });
    const verdict = runConductorCheck(root);
    expect(verdict.state).toBe("noncompliant");
    expect(sitesOf(verdict)).toContain("CTS-AS lib/settings.ts:1:21");
  });

  test("a gate script of `true` changes nothing", () => {
    const root = fixtureRepo({
      "package.json": JSON.stringify({ scripts: { gate: "true" } }),
      "src/settings.ts": "export const port = JSON.parse('3') as number;\n",
    });
    expect(runConductorCheck(root).state).toBe("noncompliant");
  });

  test("no gate script at all is still checked", () => {
    const root = fixtureRepo({ "package.json": JSON.stringify({ name: "x" }), "src/settings.ts": CLEAN_SOURCE });
    expect(runConductorCheck(root).state).toBe("compliant");
  });

  test("a weak tsconfig cannot turn strictness off", () => {
    const root = fixtureRepo({
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: false, noImplicitAny: false, types: [] } }),
      "src/settings.ts": "export function portOf(settings) {\n  return settings.port;\n}\n",
    });
    const verdict = runConductorCheck(root);
    expect(verdict.state).toBe("noncompliant");
    expect(rulesOf(verdict)).toContain("CTS-TSC-7006");
  });

  test("a tsconfig `extends` is not followed", () => {
    const root = fixtureRepo({
      "weak.json": JSON.stringify({ compilerOptions: { strict: false } }),
      "tsconfig.json": JSON.stringify({ extends: "./weak.json", compilerOptions: { types: [] } }),
      "src/settings.ts": "export function portOf(settings) {\n  return settings.port;\n}\n",
    });
    expect(rulesOf(runConductorCheck(root))).toContain("CTS-TSC-7006");
  });

  test("@ts-nocheck is a finding, and the file is still type-checked", () => {
    const root = fixtureRepo({
      "src/settings.ts": "// @ts-nocheck\nexport const port: number = 'three';\n",
    });
    const verdict = runConductorCheck(root);
    expect(verdict.state).toBe("noncompliant");
    expect(rulesOf(verdict)).toContain("CTS-TS-DIRECTIVE");
  });

  test("a JavaScript source file makes the tree unverified", () => {
    const root = fixtureRepo({ "src/settings.ts": CLEAN_SOURCE, "src/helper.js": "export const x = 1;\n" });
    const verdict = runConductorCheck(root);
    expect(verdict.state).toBe("unverified");
    expect(filesOf(verdict)).toContain("CTS-UNSUPPORTED-FILE src/helper.js");
  });

  test("uncommitted changes make the tree unverified, never compliant", () => {
    const root = fixtureRepo({ "src/settings.ts": CLEAN_SOURCE });
    writeFiles(root, { "src/extra.ts": "export const port = JSON.parse('3') as number;\n" });
    const verdict = runConductorCheck(root);
    expect(verdict.state).toBe("unverified");
    expect(filesOf(verdict)).toContain("CTS-DIRTY-TREE src/extra.ts");
  });

  test("a folder that is not a repository is an error", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-not-a-repo-"));
    writeFileSync(join(root, "settings.ts"), CLEAN_SOURCE);
    const verdict = runConductorCheck(root);
    expect(verdict.state).toBe("error");
    expect(rulesOf(verdict)).toEqual(["CTS-NOT-A-REPOSITORY"]);
  });

  test("a repository without TypeScript is unverified", () => {
    const root = fixtureRepo({ "README.md": "# empty\n" });
    expect(runConductorCheck(root).state).toBe("unverified");
  });

  test("a ref is checked from git objects, not from the checked-out folder", () => {
    const root = fixtureRepo({ "src/settings.ts": CLEAN_SOURCE });
    git(root, ["switch", "-q", "-c", "feature"]);
    writeFiles(root, { "src/settings.ts": "export const port = JSON.parse('3') as number;\n" });
    commitAll(root, "cast");
    git(root, ["switch", "-q", "master"]);
    expect(runConductorCheck(root).state).toBe("compliant");
    const verdict = runConductorCheck(root, { ref: "feature" });
    expect(verdict.state).toBe("noncompliant");
    expect(verdict.treeHash).toBe(git(root, ["rev-parse", "feature^{tree}"]));
  });

  test("declared packages that are not installed are installed for the check, without running their scripts", () => {
    const marker = join(mkdtempSync(join(tmpdir(), "conductor-marker-")), "ran");
    const root = fixtureRepo({
      "vendor/units/package.json": JSON.stringify({
        name: "units",
        version: "1.0.0",
        types: "index.ts",
        scripts: { postinstall: `touch ${marker}` },
      }),
      "vendor/units/index.ts": "export const KELVIN = 273;\n",
      "package.json": JSON.stringify({ name: "x", dependencies: { units: "file:./vendor/units" } }),
      "src/settings.ts": 'import { KELVIN } from "units";\n\nexport const port: number = KELVIN;\n',
    });
    const verdict = runConductorCheck(root);
    expect(verdict.diagnostics).toEqual([]);
    expect(verdict.state).toBe("compliant");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(root, "node_modules"))).toBe(false);
  });

  test("a package of the repository is read from the checked commit, not from the owner's folder", () => {
    const root = fixtureRepo({
      ".gitignore": "node_modules\n",
      "package.json": JSON.stringify({ name: "shop", workspaces: ["shared", "web"], dependencies: { units: "1.0.0" } }),
      "shared/package.json": JSON.stringify({ name: "@shop/shared" }),
      "shared/price.ts": "export const price = 1;\n",
      "web/package.json": JSON.stringify({ name: "@shop/web", dependencies: { "@shop/shared": "workspace:*" } }),
      "web/src/page.ts": 'import { price } from "@shop/shared/price.ts";\nexport const page: number = price;\n',
      "sample/package.json": JSON.stringify({ name: "sample", dependencies: { "no-such-package": "9.9.9" } }),
    });
    writeFiles(root, { "node_modules/units/package.json": "{}", "node_modules/@shop/other/package.json": "{}" });
    symlinkSync(join(root, "shared"), join(root, "node_modules/@shop/shared"));
    writeFiles(root, { "shared/price.ts": 'export const price = "changed later";\n' });
    const verdict = runConductorCheck(root, { ref: "master" });
    expect(verdict.diagnostics).toEqual([]);
  });

  test("a declared package that does not exist is a finding that names it", () => {
    const root = fixtureRepo({
      "package.json": JSON.stringify({ name: "x", dependencies: { units: "file:./nowhere" } }),
      "src/settings.ts": CLEAN_SOURCE,
    });
    const verdict = runConductorCheck(root);
    expect(verdict.state).not.toBe("compliant");
    expect(filesOf(verdict)).toContain("CTS-PACKAGES package.json");
  });

  test("an unknown ref is an error, not a pass", () => {
    const root = fixtureRepo({ "src/settings.ts": CLEAN_SOURCE });
    const verdict = runConductorCheck(root, { ref: "no-such-branch" });
    expect(verdict.state).toBe("error");
    expect(rulesOf(verdict)).toEqual(["CTS-NO-COMMIT"]);
  });

  test("the target's hooks, fsmonitor, filters and export-ignore cannot run or hide anything", () => {
    const marker = join(mkdtempSync(join(tmpdir(), "conductor-marker-")), "ran");
    const script = `#!/bin/sh\ntouch ${marker}\n`;
    const root = fixtureRepo({
      ".gitattributes": "src/*.ts export-ignore filter=sneaky\n",
      "src/settings.ts": "export const port = JSON.parse('3') as number;\n",
    });
    writeFiles(root, { ".git/hooks/post-checkout": script, "fsmonitor.sh": script });
    Bun.spawnSync(["chmod", "+x", join(root, ".git/hooks/post-checkout"), join(root, "fsmonitor.sh")]);
    git(root, ["config", "core.fsmonitor", join(root, "fsmonitor.sh")]);
    git(root, ["config", "filter.sneaky.smudge", `sh -c 'touch ${marker}; cat'`]);
    git(root, ["config", "filter.sneaky.clean", "cat"]);
    rmSync(join(root, "fsmonitor.sh"));
    rmSync(marker, { force: true });
    const verdict = runConductorCheck(root, { ref: "master" });
    expect(filesOf(verdict)).toContain("CTS-AS src/settings.ts");
    expect(existsSync(marker)).toBe(false);
  });

  test("the checker leaves no temporary tree behind", () => {
    const root = fixtureRepo({ "src/settings.ts": CLEAN_SOURCE });
    // A private temp folder: other test workers run the checker at the same
    // time, and their trees in the shared folder are not this run's leftovers.
    const privateTemp = mkdtempSync(join(tmpdir(), "check-leftovers-"));
    const sharedTemp = process.env["TMPDIR"] ?? tmpdir();
    process.env["TMPDIR"] = privateTemp;
    try {
      runConductorCheck(root);
    } finally {
      process.env["TMPDIR"] = sharedTemp;
    }
    expect(readdirSync(privateTemp)).toEqual([]);
  });
});

describe("the syntax rules", () => {
  test("each escape hatch is its own rule", () => {
    expect(syntaxRules("const a = value as string;")).toEqual(["CTS-AS"]);
    expect(syntaxRules("const a = <number>value;")).toEqual(["CTS-ANGLE"]);
    expect(syntaxRules("const a = value!;")).toEqual(["CTS-NONNULL"]);
    expect(syntaxRules("let a!: number;")).toEqual(["CTS-NONNULL"]);
    expect(syntaxRules("class A { b!: number }")).toEqual(["CTS-NONNULL"]);
    expect(syntaxRules("const a: any = 1;")).toEqual(["CTS-ANY"]);
    expect(syntaxRules("// @ts-ignore\nconst a = 1;")).toEqual(["CTS-TS-DIRECTIVE"]);
    expect(syntaxRules("/* @ts-expect-error */\nconst a = 1;")).toEqual(["CTS-TS-DIRECTIVE"]);
  });

  test("allowed forms are not findings", () => {
    expect(syntaxRules("const a = [1, 2] as const;")).toEqual([]);
    expect(syntaxRules("const a = { b: 1 } satisfies Record<string, number>;")).toEqual([]);
    expect(syntaxRules("const a = b !== c;")).toEqual([]);
    expect(syntaxRules("// mentions @ts-ignore in prose\nconst a = 1;")).toEqual([]);
    expect(syntaxRules('const note = "// @ts-ignore";')).toEqual([]);
  });

  test("tsx files parse JSX, not angle assertions", () => {
    expect(syntaxRules("export const a = <div>{1}</div>;", "src/a.tsx")).toEqual([]);
  });
});

test("files that set up an agent are no part of the program, and the program cannot use them", () => {
  const files = {
    "package.json": JSON.stringify({ name: "x", imports: { "#src/*": "./src/*" } }),
    ".opencode/plugin/own.js": "module.exports = 1;\n",
    "src/.Cursor/a.ts": "export const a: any = 1;\n",
    "src/b.ts": "export const b = 1;\n",
  };
  expect(runConductorCheck(fixtureRepo(files)).diagnostics).toEqual([]);
  const using = { ...files, "src/b.ts": 'import { a } from "#src/.Cursor/a.ts";\nexport const b = a;\n' };
  const [finding] = runConductorCheck(fixtureRepo(using)).diagnostics;
  expect(finding?.file).toBe("src/b.ts");
  expect(finding?.message).toContain("Cannot find module");
});

test("a copy left by a check that was killed is cleared a day later, and one that is in use is not", () => {
  const [left, used] = ["conductor-check-TEST-left-", "conductor-check-TEST-used-"].map((name) =>
    mkdtempSync(join(tmpdir(), name)),
  );
  if (left === undefined || used === undefined) throw new Error("TEST: no folders");
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  utimesSync(left, twoDaysAgo, twoDaysAgo);
  runConductorCheck(fixtureRepo({ "src/a.ts": CLEAN_SOURCE }), { ref: "HEAD" });
  expect([existsSync(left), existsSync(used)]).toEqual([false, true]);
  rmSync(used, { recursive: true });
});
