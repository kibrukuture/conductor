import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  COMPILER_OPTIONS,
  findScriptCommand,
  prepareProject,
  runConductorCheck,
  runProjectTests,
} from "#src/capabilities/enforcement/index.ts";
import { CLEAN_SOURCE, commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

const roots: string[] = [];

/** `@types/bun` is declared, so no test of the setup asks a registry for anything. */
const PACKAGE = { name: "x", devDependencies: { "@types/bun": "^1.4.5" } };

function projectWith(files: Readonly<Record<string, string>>): string {
  const root = fixtureRepo(files);
  roots.push(root);
  return root;
}

function setupWith(files: Readonly<Record<string, string>>): string {
  return projectWith({ "package.json": JSON.stringify(PACKAGE), ...files });
}

function jsonAt(root: string, file: string): unknown {
  return JSON.parse(readFileSync(join(root, file), "utf8"));
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

describe("Conductor owns the setup", () => {
  test("an empty project gets the settings the check uses", () => {
    const root = setupWith({ "src/a.ts": CLEAN_SOURCE });
    prepareProject(root);
    expect(jsonAt(root, "tsconfig.json")).toEqual({ compilerOptions: { ...COMPILER_OPTIONS, lib: ["ESNext"] } });
    expect(jsonAt(root, "package.json")).toEqual({
      ...PACKAGE,
      type: "module",
      imports: { "#src/*": "./src/*", "#test/*": "./test/*" },
    });
    expect(readFileSync(join(root, ".gitignore"), "utf8")).toContain("node_modules/\n");
  });

  test("a second time changes nothing", () => {
    const root = setupWith({ "src/a.ts": CLEAN_SOURCE });
    prepareProject(root);
    commitAll(root, "setup");
    prepareProject(root);
    expect(git(root, ["status", "--porcelain"])).toBe("");
  });

  test("loosened settings are put back; everything else in package.json is the project's", () => {
    const root = setupWith({
      "src/a.ts": CLEAN_SOURCE,
      "tsconfig.json": '{ "extends": "./loose.json", "compilerOptions": { "strict": false }, "exclude": ["src"] }',
      "package.json": JSON.stringify({ ...PACKAGE, type: "commonjs", imports: { "#bench/*": "./bench/*" }, bin: "a" }),
    });
    prepareProject(root);
    expect(jsonAt(root, "tsconfig.json")).toEqual({ compilerOptions: { ...COMPILER_OPTIONS, lib: ["ESNext"] } });
    expect(jsonAt(root, "package.json")).toMatchObject({
      type: "module",
      bin: "a",
      imports: { "#src/*": "./src/*", "#bench/*": "./bench/*" },
    });
  });

  test("only a project with a page knows the browser", () => {
    const root = setupWith({ "src/page.tsx": "export const page = 1;\n" });
    prepareProject(root);
    expect(jsonAt(root, "tsconfig.json")).toMatchObject({
      compilerOptions: { lib: ["ESNext", "DOM", "DOM.Iterable"] },
    });
  });

  test("changed code is formatted, whatever formatter settings the project brings", () => {
    const root = setupWith({
      "src/a.ts": CLEAN_SOURCE,
      "biome.json": '{ "root": true, "formatter": { "enabled": false } }',
      "src/biome.json": '{ "root": true, "formatter": { "enabled": false } }',
      "src/old.ts": "export const   old = 1\n",
    });
    writeFiles(root, {
      "src/b.ts": 'import { z } from "#src/z.ts"\nimport { a } from "#src/a.ts"\nexport const   b = [a,z]\n',
      "src/broken.ts": "export const = ;\n",
    });
    prepareProject(root);
    expect(readFileSync(join(root, "src/b.ts"), "utf8")).toBe(
      'import { a } from "#src/a.ts";\nimport { z } from "#src/z.ts";\nexport const b = [a, z];\n',
    );
    expect(readFileSync(join(root, "src/broken.ts"), "utf8")).toBe("export const = ;\n");
    // A file this step did not touch is not its business.
    expect(readFileSync(join(root, "src/old.ts"), "utf8")).toBe("export const   old = 1\n");
  });

  test("imports are written the one allowed way, and what they need is declared", () => {
    const root = setupWith({
      "package.json": JSON.stringify({ ...PACKAGE, workspaces: ["shared", "web"] }),
      "shared/package.json": JSON.stringify({ name: "@shop/shared" }),
      "shared/price.ts": "export const price = 1;\n",
      "web/package.json": JSON.stringify({ name: "@shop/web" }),
      "web/src/lib/sum/index.ts": "export interface Sum { readonly total: number }\nexport const sum = 1;\n",
      "web/hooks/use-sum.tsx": "export const useSum = 1;\n",
      "web/env.ts": "export const ENV = 1;\n",
      "web/src/old.ts": 'export { sum } from "./lib/sum";\n',
    });
    writeFiles(root, {
      "web/src/page.ts": `import { mock } from "bun:test";
import { gone } from "./gone";
import { Sum, sum } from "./lib/sum";
import { useSum } from "@/hooks/use-sum";
import { ENV } from "../env.js";
import { price } from "../../shared/price";
import { price as again } from "@shop/shared/price.ts";
import { unused } from "@/lib/sum";
mock.module("@/lib/sum", () => ({ sum: 2 }));
export const page: Sum = { total: sum + useSum + ENV + price + again + gone };
`,
    });
    prepareProject(root);
    const page = readFileSync(join(root, "web/src/page.ts"), "utf8");
    for (const line of [
      'import { type Sum, sum } from "#src/lib/sum/index.ts";',
      'import { useSum } from "#hooks/use-sum.tsx";',
      'import { ENV } from "#root/env.ts";',
      'import { price as again, price } from "@shop/shared/price.ts";',
      'mock.module("#src/lib/sum/index.ts", ',
      'import { gone } from "./gone";',
    ]) {
      expect(page).toContain(line);
    }
    expect(page).not.toContain("unused");
    expect(jsonAt(root, "web/package.json")).toMatchObject({
      imports: { "#hooks/*": "./hooks/*", "#root/*": "./*", "#src/*": "./src/*" },
      dependencies: { "@shop/shared": "workspace:*" },
    });
    // A file this step did not touch is not its business.
    expect(readFileSync(join(root, "web/src/old.ts"), "utf8")).toContain('"./lib/sum"');
  });

  test("a package.json that cannot be read is left for the agent to repair", () => {
    const root = setupWith({ "src/a.ts": CLEAN_SOURCE, "package.json": "{ broken" });
    prepareProject(root);
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe("{ broken");
  });

  test("Conductor's own repository is set up the same way", () => {
    const options = jsonAt(join(import.meta.dir, ".."), "tsconfig.json");
    expect(options).toEqual({ compilerOptions: { ...COMPILER_OPTIONS, lib: ["ESNext"] } });
  });
});

describe("the check reads no setting of the project", () => {
  const loose = "export function size(list: string[]) { const unused = 1; return list[0].length; }\n";
  const hostile = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: { strict: false, types: ["nothing"], lib: ["ES5"], paths: { "*": ["./any/*"] }, noCheck: true },
      exclude: ["src"],
      files: [],
    }),
    "biome.json": '{ "linter": { "enabled": false } }',
    "eslint.config.ts": "export const rules = {};\n",
    "bunfig.toml": "",
  };

  test("the findings are the same with and without hostile settings", () => {
    const findingsOf = (files: Readonly<Record<string, string>>) =>
      runConductorCheck(projectWith({ "src/a.ts": loose, ...files })).diagnostics;
    const plain = findingsOf({});
    expect(plain.length).toBeGreaterThan(0);
    expect(findingsOf(hostile)).toEqual(plain);
  });
});

describe("the project's tests", () => {
  const passing = 'import { expect, test } from "bun:test";\ntest("adds", () => expect(1 + 1).toBe(2));\n';

  test("that pass are enough", async () => {
    const root = projectWith({ "src/a.ts": CLEAN_SOURCE, "test/a.test.ts": passing });
    expect(await runProjectTests(root, "HEAD")).toBeNull();
    expect(existsSync(join(root, ".conductor"))).toBe(false);
  });

  test("that fail are a finding with their output", async () => {
    const failing = passing.replace("toBe(2)", "toBe(3)");
    const root = projectWith({ "src/a.ts": CLEAN_SOURCE, "test/a.test.ts": failing });
    const finding = await runProjectTests(root, "HEAD");
    expect(finding?.ruleId).toBe("CTS-TESTS-FAILED");
    expect(finding?.message).toContain("Expected: 3");
  });

  test("that never ran prove nothing, whatever they print and whatever a script says", async () => {
    const pretend = 'console.log("12 pass, 0 fail, Ran 12 tests");\nexport const count = 12;\n';
    const script = JSON.stringify({ scripts: { test: "true" } });
    for (const files of [{}, { "test/a.test.ts": pretend }, { "package.json": script }]) {
      const root = projectWith({ "src/a.ts": CLEAN_SOURCE, ...files });
      expect((await runProjectTests(root, "HEAD"))?.ruleId).toBe("CTS-NO-TESTS");
    }
  });

  test("are those of the commit, not of the folder", async () => {
    const root = projectWith({ "src/a.ts": CLEAN_SOURCE });
    writeFiles(root, { "test/a.test.ts": passing });
    expect((await runProjectTests(root, "HEAD"))?.ruleId).toBe("CTS-NO-TESTS");
  });
});

describe("a script of package.json is no proof", () => {
  test("it is found in a line of commands", () => {
    for (const line of [
      "npm test",
      "npm run build",
      "bun run check",
      "bun run check && bun test",
      "cd web && CI=1 pnpm test",
      "yarn build",
    ]) {
      expect(findScriptCommand(line)).not.toBeNull();
    }
  });

  test("a program named by its file or its own name is fine", () => {
    for (const line of [
      "bun test",
      "bun run src/cli.ts add",
      "bun src/cli.ts",
      "npm install zod",
      "grep -q 'npm test' a",
    ]) {
      expect(findScriptCommand(line)).toBeNull();
    }
  });
});
