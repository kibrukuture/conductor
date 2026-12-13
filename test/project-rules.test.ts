import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  findForbiddenFile,
  PROJECT_RULES,
  type ProjectExample,
  renderCodeRules,
  runConductorCheck,
} from "#src/capabilities/enforcement/index.ts";
import { fixtureRepo } from "#test/enforcement-fixtures.ts";

const IMPORTS = { "#src/*": "./src/*", "#test/*": "./test/*", "#lib/*": "./lib/*" };

function findingsOf(example: ProjectExample): { readonly ruleId: string; readonly message: string }[] {
  const root = fixtureRepo({ "package.json": JSON.stringify({ name: "example", imports: IMPORTS }), ...example });
  try {
    return runConductorCheck(root).diagnostics.map(({ ruleId, message }) => ({ ruleId, message }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("every project rule proves itself", () => {
  for (const rule of Object.values(PROJECT_RULES)) {
    test(`${rule.id} refuses its bad projects and accepts its good ones`, () => {
      expect(rule.badExamples.length).toBeGreaterThan(0);
      expect(rule.goodExamples.length).toBeGreaterThan(0);
      for (const example of rule.badExamples) {
        expect(findingsOf(example).map((finding) => finding.ruleId)).toEqual([rule.id]);
      }
      for (const example of rule.goodExamples) expect(findingsOf(example)).toEqual([]);
    }, 60_000);

    test(`${rule.id} is told to the agent`, () => {
      expect(renderCodeRules()).toContain(`${rule.id}: ${rule.message}. ${rule.fixRecipe}`);
    });
  }
});

describe("dependencies", () => {
  test("a circle names every file on it", () => {
    const [finding] = findingsOf({
      "src/a.ts": 'import { b } from "#src/b.ts";\nexport const a = () => b;\n',
      "src/b.ts": 'import { c } from "#src/c.ts";\nexport const b = () => c;\n',
      "src/c.ts": 'import { a } from "#src/a.ts";\nexport const c = () => a;\n',
    });
    expect(finding?.message).toEndWith("src/a.ts -> src/b.ts -> src/c.ts -> src/a.ts");
  });

  test("a relative import counts too, whatever else is wrong with it", () => {
    const ids = findingsOf({
      "src/a.ts": 'import { b } from "./b.ts";\nexport const a = () => b;\n',
      "src/b.ts": 'import { a } from "./a.ts";\nexport const b = () => a;\n',
    }).map((finding) => finding.ruleId);
    expect(ids).toContain("CTS-IMPORT-CYCLE");
  });

  test("the code that starts everything may connect adapters", () => {
    expect(
      findingsOf({
        "src/capabilities/orders/adapters/store.ts": "export const store = 1;\n",
        "src/app/main.ts":
          'import { store } from "#src/capabilities/orders/adapters/store.ts";\nexport const main = store;\n',
      }),
    ).toEqual([]);
  });

  test("a folder may hold many files: a number is no rule", () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 30; index++) files[`src/part-${index}.ts`] = `export const part = ${index};\n`;
    expect(findingsOf(files)).toEqual([]);
  });
});

describe("a plan cannot ask for a file no commit may hold", () => {
  test("the rule that would refuse it is named", () => {
    expect(findForbiddenFile("test -f src/TodoList.tsx")).toEqual({
      path: "src/TodoList.tsx",
      rule: PROJECT_RULES.fileName,
    });
    expect(findForbiddenFile("src/utils.ts")?.rule).toBe(PROJECT_RULES.grabBag);
    expect(findForbiddenFile("src/types.d.ts")?.rule.id).toBe("CTS-DECLARE");
  });

  test("other words and paths are no business of it", () => {
    expect(findForbiddenFile("grep -q TodoList src/todo-list.tsx && bun test README.md")).toBeNull();
    expect(findForbiddenFile("test -f /Users/ada/lib/a.ts")).toBeNull();
  });
});

describe("spare code", () => {
  const unusedIn = (example: ProjectExample) =>
    findingsOf(example)
      .filter((finding) => finding.ruleId === PROJECT_RULES.unusedExport.id)
      .map((finding) => finding.message.split(": ").at(-1));

  test("what a package hands out is for others to use", () => {
    const files = {
      "src/index.ts": "export const a = 1;\nexport const spare = 2;\n",
      "src/cli.ts": 'import { a } from "#src/index.ts";\nconsole.log(a);\n',
    };
    expect(unusedIn(files)).toEqual(["spare"]);
    const packageText = JSON.stringify({ name: "example", imports: IMPORTS, exports: { ".": "./src/index.ts" } });
    expect(unusedIn({ ...files, "package.json": packageText })).toEqual([]);
  });

  test("a use inside an object, a type, a template or a test is a use; the same word elsewhere is none", () => {
    const names = unusedIn({
      "src/a.ts":
        "export const a = 1;\nexport const b = 2;\nexport interface Row {\n  readonly id: number;\n}\nexport const c = 3;\nexport const round = 4;\n",
      "src/b.ts":
        'import { a, b, type Row } from "#src/a.ts";\nexport const row: Row = { id: 1 };\nexport const all = { a };\nconsole.log(`${b}`, Math.round(1), row, all);\n',
      "src/b.test.ts":
        'import { expect, test } from "bun:test";\nimport { c } from "#src/a.ts";\ntest("c", () => expect(c).toBe(3));\n',
    });
    expect(names).toEqual(["round"]);
  });
});
