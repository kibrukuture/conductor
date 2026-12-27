import { describe, expect, test } from "bun:test";
import { composePrompt } from "#src/agent/prompt.ts";
import {
  CHECK_RULES,
  renderCodeRules,
  runConductorCheck,
  SOURCE_RULES,
  scanSyntax,
} from "#src/capabilities/enforcement/index.ts";
import { CLEAN_SOURCE, fixtureRepo, writeFiles } from "#test/enforcement-fixtures.ts";

function ruleIds(source: string, file = "src/a.ts"): string[] {
  return scanSyntax(source, file).map((diagnostic) => diagnostic.ruleId);
}

describe("every source rule proves itself", () => {
  for (const rule of Object.values(SOURCE_RULES)) {
    test(`${rule.id} rejects its bad examples and accepts its good ones`, () => {
      expect(rule.badExamples.length).toBeGreaterThan(0);
      expect(rule.goodExamples.length).toBeGreaterThan(0);
      for (const source of rule.badExamples) expect(ruleIds(source)).toEqual([rule.id]);
      for (const source of rule.goodExamples) expect(ruleIds(source)).toEqual([]);
    });
  }

  test("no two rules share an id", () => {
    const ids = Object.values(SOURCE_RULES).map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("a relative import names its own replacement", () => {
  const fixOf = (path: string, file: string, packageDir = "") =>
    scanSyntax(`import { a } from "${path}";`, file, packageDir)[0]?.fixRecipe ?? "";

  test("worked out from where the file is", () => {
    expect(fixOf("./b.ts", "src/app/a.ts")).toContain('"#src/app/b.ts"');
    expect(fixOf("../src/b.ts", "tests/a.test.ts")).toContain('"#src/b.ts"');
    expect(fixOf("../src/b.ts", "tests/a.test.ts")).toContain('"imports": { "#src/*": "./src/*" }');
    expect(fixOf("../index.ts", "src/a.ts")).toContain('"#root/index.ts"');
  });

  test("inside the package that holds the file", () => {
    const fix = fixOf("./b.ts", "packages/web/src/a.ts", "packages/web");
    expect(fix).toContain('"#src/b.ts"');
    expect(fix).toContain("packages/web/package.json");
    expect(fixOf("../../api/src/b.ts", "packages/web/src/a.ts", "packages/web")).toContain("by its name");
  });
});

describe("syntax outside the allowed list", () => {
  const REJECTED: Readonly<Record<string, string>> = {
    "declare module": 'declare module "untyped" { export const a: number; }',
    "declare global": "declare global { interface Window { a: number } }",
    "const enum": "const enum Color { Red }",
    using: "using handle = open();",
    "await using": "await using handle = open();",
    "do while": "do { step(); } while (busy);",
    label: "outer: while (busy) { step(); }",
    with: "with (scope) { step(); }",
    debugger: "debugger;",
    "empty statement": "const a = 1;;",
    decorator: "@sealed class A {}",
    setter: "class A { set size(next: number) {} }",
    "object setter": "const a = { set size(next: number) {} };",
    static: "class A { static size = 1; }",
    "static block": "class A { static { step(); } }",
    protected: "class A { protected size = 1; }",
    "hash private": "class A { #size = 1; }",
    "class expression": "const A = class {};",
    "function expression": "const f = function () {};",
    "loose equal": "const a = b == c;",
    "loose unequal": "const a = b != c;",
    comma: "const a = (b, c);",
    delete: "delete record.name;",
    "import equals": 'import fs = require("fs");',
    "export equals": "export = settings;",
    "export namespace": 'export * as tools from "#src/tools.ts";',
    "export everything": 'export * from "#src/tools.ts";',
    getter: "class A { get size(): number { return 1; } }",
    "object getter": "const a = { get size(): number { return 1; } };",
    "import type call": 'type A = import("zod").ZodType;',
    "this type": "interface A { next: () => this }",
    "new target": "function f() { return new.target; }",
    "unlisted construct": "type A = { new (): number };",
  };
  for (const [name, source] of Object.entries(REJECTED)) {
    test(`${name} is one CTS-SYNTAX finding`, () => {
      expect(ruleIds(source)).toEqual(["CTS-SYNTAX"]);
    });
  }

  test("ordinary code, types, tagged templates and JSX are allowed", () => {
    const source = `import { z } from "zod";
export type Pick2<T> = { readonly [K in keyof T]?: T[K] };
export type Item<T> = T extends readonly (infer U)[] ? U : never;
export type Route = \`/\${string}\`;
export type Pair = [first: number, ...rest: string[]];
export async function list(names: readonly string[]): Promise<string> {
  for (const [index, name] of names.entries()) if (index > 2 && name !== "") break;
  const text = await Bun.$\`ls \${names}\`.text();
  return text ?? z.string().parse(names[0]);
}
`;
    expect(ruleIds(source)).toEqual([]);
    expect(ruleIds("export const a = <><b id='x' {...rest}>{1} two</b><br /></>;", "src/a.tsx")).toEqual([]);
  });

  test("a rejected construct hides no other rule inside it", () => {
    expect(ruleIds("namespace A { export const a = b as string; }")).toEqual(["CTS-SYNTAX", "CTS-AS"]);
  });

  test("the finding names the construct and says what to write instead", () => {
    const [finding] = scanSyntax("enum Status { Open }", "src/a.ts");
    expect(finding?.message).toBe("`enum` is not part of Conductor TS");
    expect(finding?.fixRecipe).toContain('type Status = "open" | "closed"');
  });

  test("a project with an enum is noncompliant", () => {
    const root = fixtureRepo({ "src/a.ts": CLEAN_SOURCE, "src/status.ts": "export enum Status {\n  Open,\n}\n" });
    const verdict = runConductorCheck(root);
    expect(verdict.state).toBe("noncompliant");
    expect(verdict.diagnostics.map((entry) => `${entry.ruleId} ${entry.file}:${entry.line}`)).toContain(
      "CTS-SYNTAX src/status.ts:1",
    );
  });
});

describe("the agent is told the rules", () => {
  test("the text names every rule and is never cut to fit", () => {
    const text = renderCodeRules();
    for (const rule of Object.values(SOURCE_RULES)) expect(text).toContain(`${rule.id}: `);
    expect(text).toContain(`${CHECK_RULES.unsupportedFile.id}: `);
    expect(text).toContain("`enum`");
    const prompt = composePrompt(
      {
        goal: "g",
        step: { key: "s", title: "t", description: "d" },
        acceptance: [],
        constraints: [],
        codeRules: text,
        verification: { command: "true", expected: "exit 0" },
      },
      { tokenBudget: 1, delta: true },
    );
    expect(prompt.text).toContain(text);
  });
});

describe("switching a check off", () => {
  test("a finding points at the line of the comment, also inside a longer one", () => {
    const source = "export const a = 1;\n/**\n * Adds.\n * eslint-disable no-console\n */\nexport const b = 2;";
    expect(scanSyntax(source, "src/a.ts").map((entry) => `${entry.ruleId}:${entry.line}`)).toEqual([
      "CTS-SUPPRESSION:4",
    ]);
  });

  test("text between JSX tags is content; a comment in JSX is a comment", () => {
    expect(ruleIds("export const a = <p>// eslint-disable</p>;", "src/a.tsx")).toEqual([]);
    expect(ruleIds("export const a = <p>{/* eslint-disable */ b}</p>;", "src/a.tsx")).toEqual(["CTS-SUPPRESSION"]);
  });
});

describe("an any nobody wrote", () => {
  const LEAKS: Readonly<Record<string, string>> = {
    "an untyped constant": "export const body = JSON.parse(text);",
    "a typed constant": "export const body: { readonly a: string } = JSON.parse(text);",
    "a typed return": "export function read(): string { return JSON.parse(text); }",
    "a typed argument": "export const size = measure(JSON.parse(text));",
    "a member": "export const name: unknown = JSON.parse(text).name;",
    "a call": "export const name: unknown = JSON.parse(text)();",
    "a condition": "export function read(): number { if (JSON.parse(text)) return 1; return 2; }",
    "joined to a text": 'export const name = "a" + JSON.parse(text);',
    "a spread": "export const body = { ...JSON.parse(text) };",
    "a promise of any": "export function read(): Promise<string> { return new Response(text).json(); }",
    "an awaited any": "export async function read(): Promise<string> { return await new Response(text).json(); }",
    "an array of any": "export function read(input: unknown): string[] { return Array.isArray(input) ? input : []; }",
    "an entry of an array of any":
      "export function read(input: unknown): string { return Array.isArray(input) ? input[0] : text; }",
  };
  const PRELUDE =
    "export const text: string = String(1);\nexport function measure(a: string): number { return a.length; }\n";

  function leaksIn(files: Readonly<Record<string, string>>): string[] {
    const verdict = runConductorCheck(fixtureRepo({ "src/measure.ts": CLEAN_SOURCE, ...files }));
    return verdict.diagnostics.map((entry) => `${entry.ruleId} ${entry.file}:${entry.line}`);
  }

  test("used as a known type is a finding", () => {
    const files = Object.entries(LEAKS).map(
      ([name, source]) => [`src/${name.replaceAll(" ", "-")}.ts`, PRELUDE + source] as const,
    );
    const found = leaksIn({
      "index.html": "<p>",
      ...Object.fromEntries(files),
    });
    for (const [file] of files) expect(found).toContain(`CTS-ANY-LEAK ${file}:3`);
    expect(new Set(found.map((entry) => entry.split(" ")[0]))).toEqual(new Set(["CTS-ANY-LEAK"]));
  });

  test("held as unknown until it is decoded is not a finding", () => {
    const source = `${PRELUDE}
export function read(): unknown { return JSON.parse(text); }
export const body: unknown = JSON.parse(text);
export const list: readonly unknown[] = Array.isArray(body) ? body : [];
export const copy = JSON.stringify(JSON.parse(text));
export const isMissing = JSON.parse(text) === null || typeof JSON.parse(text) === "string";
`;
    expect(leaksIn({ "src/a.ts": source })).toEqual([]);
  });

  test("a package without types may be imported, and every use of it must check it", () => {
    const root = fixtureRepo({
      ".gitignore": "node_modules\n",
      "package.json": JSON.stringify({ name: "x", type: "module", dependencies: { legacy: "1.0.0" } }),
      "src/good.ts": `import format from "legacy";
const tool: unknown = format;
export const text: unknown = typeof tool === "function" ? tool("a") : null;
`,
      "src/bad.ts": 'import format from "legacy";\nexport const text: string = format("a");\n',
    });
    writeFiles(root, {
      "node_modules/legacy/package.json": JSON.stringify({ name: "legacy", version: "1.0.0", main: "index.js" }),
      "node_modules/legacy/index.js": "module.exports = (text) => text;\n",
    });
    const found = runConductorCheck(root).diagnostics.map((entry) => `${entry.ruleId} ${entry.file}:${entry.line}`);
    expect(new Set(found)).toEqual(new Set(["CTS-ANY-LEAK src/bad.ts:2"]));
  });

  test("what only the types can show is a finding", () => {
    const prelude = "export async function run(): Promise<number> { return 1; }\n";
    const bad: Readonly<Record<string, string>> = {
      "CTS-FORGOTTEN-PROMISE a": "export function start(): void { run(); }",
      "CTS-FORGOTTEN-PROMISE b": "export function start(): void { run().then((count) => count + 1); }",
      "CTS-FORGOTTEN-PROMISE c": "export function start(): void { run().finally(() => run()); }",
      "CTS-FORGOTTEN-PROMISE d":
        "export function start(list: string[]): void { list.forEach(async () => { await run(); }); }",
      "CTS-OPEN-SWITCH a":
        "export function price(a: 's' | 'm' | 'l'): number { let sum = 0; switch (a) { case 's': sum = 1; break; case 'm': sum = 2; } return sum; }",
      "CTS-OBJECT-TEXT a": "export function show(a: { id: number }): string { return `order ${a}`; }",
      "CTS-OBJECT-TEXT b": "export function show(a: { id: number }): string { return String(a); }",
      "CTS-NUMBER-CONDITION a": "export function size(a?: number): string { return a ? 'set' : 'missing'; }",
      "CTS-NUMBER-CONDITION b": "export function size(a: number | null): number { if (!a) return 5; return a; }",
      "CTS-NUMBER-CONDITION c": "export function size(a: number): number { return a || 5; }",
      "CTS-CHANGED-INPUT a": "export function top(a: number[]): number | undefined { return a.sort()[0]; }",
      "CTS-CHANGED-INPUT b": "export function add(a: string[]): void { a.push('x'); }",
      "CTS-CHANGED-INPUT c": "export function set(a: string[]): void { a[0] = 'x'; }",
    };
    const files = Object.entries(bad).map(
      ([name, source]) => [`src/${name.replace(" ", "-").toLowerCase()}.ts`, prelude + source] as const,
    );
    const good = `${prelude}
export async function start(): Promise<void> { await run(); run().catch(report); void run(); }
function report(error: unknown): void { console.error(error); }
export function chain(): Promise<number> { return run().then((count) => count + 1, () => 0); }
export function size(list: readonly string[], a?: number): number { return list.length ? (a ?? 5) : a !== undefined ? a : 0; }
export function price(a: "s" | "m"): number { switch (a) { case "s": return 1; case "m": return 2; } }
export function cost(a: "s" | "m" | "l"): number { switch (a) { case "s": return 1; default: return 2; } }
export function grade(a: string): number { let sum = 0; switch (a) { case "s": sum = 1; } return sum; }
export function show(a: { id: number }, day: Date, error: Error, part: RegExp): string { return \`\${a.id} \${day} \${error} \${part} \${[1]}\`; }
export function isBusy(a: number, list?: readonly string[]): boolean { return Boolean(list?.length) || a > 0; }
export function order(list: readonly number[][]): number[][] { return list.toSorted((a, b) => a.length - b.length || 1); }
export function add(...list: string[]): string[] { list.push("x"); const own = [...list]; own.sort(); return own; }
`;
    const found = leaksIn({ ...Object.fromEntries(files), "src/good.ts": good });
    expect(found.toSorted()).toEqual(
      Object.keys(bad)
        .map((name) => `${name.slice(0, -2)} src/${name.replace(" ", "-").toLowerCase()}.ts:2`)
        .toSorted(),
    );
  });

  test("a declaration file is a finding by itself", () => {
    const found = leaksIn({
      "src/legacy.d.ts": "export function format(a: string): string;\n",
      "src/css.d.css.ts": "export const a: string;\n",
    });
    expect(found.filter((entry) => entry.startsWith("CTS-DECLARE"))).toEqual([
      "CTS-DECLARE src/css.d.css.ts:1",
      "CTS-DECLARE src/legacy.d.ts:1",
    ]);
  });
});
