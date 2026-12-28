/**
 * The Conductor TS rules. Each rule has one fixed message and one fix recipe,
 * so a repair prompt always says what to write instead, never only what failed.
 */
export interface CheckRule {
  readonly id: string;
  readonly message: string;
  readonly fixRecipe: string;
}

/** A rule on how source code is written, with the code that proves it fires and the code that shows it stays quiet. */
export interface SourceRule extends CheckRule {
  readonly badExamples: readonly string[];
  readonly goodExamples: readonly string[];
}

/** Bumped whenever a rule is added, removed or changes meaning. */
export const RULES_VERSION = "cts-14";

function rule(id: string, message: string, fixRecipe: string): CheckRule {
  return { id, message, fixRecipe };
}

function source(
  id: string,
  message: string,
  fixRecipe: string,
  badExamples: readonly string[],
  goodExamples: readonly string[],
): SourceRule {
  return { id, message, fixRecipe, badExamples, goodExamples };
}

/**
 * The rules read from the syntax alone. A rule without both kinds of example
 * fails the build, and `conduct rules` is generated from this list.
 */
export const SOURCE_RULES = {
  syntax: {
    id: "CTS-SYNTAX",
    message: "this syntax is not part of Conductor TS",
    fixRecipe:
      "Only listed syntax is allowed. Write the same thing with functions, plain objects, types and named imports.",
    badExamples: [
      "enum Color { Red }",
      "namespace Tools { export const a = 1; }",
      "var a = 1;",
      "for (const key in record) use(key);",
    ],
    goodExamples: ['type Color = "red" | "blue";', "const a = 1;", "for (const key of keys) use(key);"],
  },
  as: source(
    "CTS-AS",
    "type assertion with `as` is not allowed",
    "Decode unknown data with a schema (zod safeParse) or narrow it with `typeof`, `in` or `===`; `as const` is the only allowed form.",
    ["const a = value as string;"],
    ["const a = [1, 2] as const;", "const a = { b: 1 } satisfies Record<string, number>;"],
  ),
  angle: source(
    "CTS-ANGLE",
    "angle-bracket type assertion `<T>value` is not allowed",
    "Decode unknown data with a schema or narrow it with `typeof`, `in` or `===` instead of asserting its type.",
    ["const a = <number>value;"],
    ["const a = identity<number>(value);"],
  ),
  nonNull: source(
    "CTS-NONNULL",
    "non-null assertion `!` is not allowed",
    "Handle the null or undefined case explicitly: check it, throw a named error, or return early.",
    ["const a = value!;", "let a!: number;", "class A { b!: number }"],
    ["const a = b !== c;", "const a = b?.c ?? 0;"],
  ),
  any: source(
    "CTS-ANY",
    "the `any` type is not allowed",
    "Use `unknown` and narrow it, or write the precise type.",
    ["const a: any = 1;", "function f(a: any[]): void {}"],
    ["const a: unknown = 1;"],
  ),
  predicate: source(
    "CTS-PREDICATE",
    "a hand-written `value is T` or `asserts value is T` is not allowed; the compiler believes it without checking",
    'For outside data use a schema (zod safeParse). A small check may leave the return type out, but TypeScript only works out a predicate when the body is one `return` of one condition, such as `return typeof x === "string"`; with a second `return` it stays a plain boolean. Then write the check where the value is used, or return the checked value itself (`string[] | null`). Instead of an assertion function, return the checked value or throw.',
    [
      "function isUser(input: unknown): input is User { return true; }",
      "const names = list.filter((name): name is string => name !== null);",
      "function assertUser(input: unknown): asserts input is User {}",
      "function assert(condition: unknown): asserts condition {}",
    ],
    [
      "const names = list.filter((name) => name !== null);",
      'function nameOf(input: string | null): string { if (input === null) throw new Error("no name"); return input; }',
    ],
  ),
  declare: source(
    "CTS-DECLARE",
    "`declare` and .d.ts files are not allowed; they describe code nobody checked",
    "Import the real typed code. For an untyped package, import it, hold what it returns as `unknown` and decode it with a schema. In a class use `abstract` or a constructor parameter.",
    ["declare const version: string;", "class A { declare size: number; }"],
    ['const version = "1";', "abstract class A { abstract readonly size: number; }"],
  ),
  returnGeneric: source(
    "CTS-RETURN-GENERIC",
    "a type parameter that no parameter uses is not allowed; the caller picks the type and nothing checks it",
    "Take the proof as a parameter: a schema (`read<S extends z.ZodType>(schema: S, text: string): z.output<S>`) or a value of that type. If there is only one type, write it out.",
    [
      "function read<T>(text: string): T { return load(text); }",
      "const read = <T,>(text: string): T[] => load(text);",
      "interface Store { get<T>(key: string): T | null }",
      "type Read = <T>(text: string) => Promise<T>;",
    ],
    [
      "function first<T>(list: readonly T[]): T | undefined { return list[0]; }",
      "function pick<T, K extends keyof T>(input: T, key: K): T[K] { return input[key]; }",
      "function run<T>(work: () => Promise<T>): Promise<T> { return work(); }",
      "interface Store<T> { get(key: string): T | null }",
    ],
  ),
  overload: source(
    "CTS-OVERLOAD",
    "function overloads are not allowed; the compiler does not check that the body keeps each promise",
    "Write one signature with a union, or two functions with two names.",
    [
      "function f(a: string): string;\nfunction f(a: string): string { return a; }",
      "interface A { f(a: string): void; f(a: number): void }",
    ],
    [
      "function f(a: string | number): string { return String(a); }",
      "abstract class A { abstract f(a: string): void; }",
    ],
  ),
  vagueType: source(
    "CTS-VAGUE-TYPE",
    "`{}`, `object`, `Object` and `Function` are not allowed as types; they accept almost anything",
    "Write the real shape or the function's signature; use `unknown` for a value you have not checked and `Record<string, unknown>` for any object.",
    ["let a: {};", "let a: object;", "let a: Object;", "let a: Function;"],
    ["let a: Record<string, unknown>;", "let a: () => void;"],
  ),
  tsDirective: source(
    "CTS-TS-DIRECTIVE",
    "a TypeScript suppression comment is not allowed",
    "Remove the @ts-ignore / @ts-expect-error / @ts-nocheck comment and fix the type error it hides.",
    [
      "// @ts-ignore\nconst a = 1;",
      "/* @ts-expect-error */\nconst a = 1;",
      "// @ts-nocheck\nconst a = 1;",
      "const a = `${b} x`;\n// @ts-ignore\nconst c = 1;",
      "const a = /`/;\n// @ts-ignore\nconst c = 1;",
      "const a = `${/* @ts-ignore */ b}`;",
    ],
    ["// mentions @ts-ignore in prose\nconst a = 1;", 'const note = "// @ts-ignore";'],
  ),
  suppression: source(
    "CTS-SUPPRESSION",
    "a comment that switches off a check or changes how the file is compiled is not allowed",
    "Remove the comment and fix what it hides. No comment changes what Conductor checks or how it compiles a file.",
    [
      "// eslint-disable-next-line no-console\nconst a = 1;",
      "/* eslint no-console: 0 */\nconst a = 1;",
      "/* global window, document:readonly */\nconst a = 1;",
      "const a = 1; // biome-ignore lint/style/useConst: later",
      "const b = `${a} x`;\n// prettier-ignore\nconst c = 1;",
      "/**\n * istanbul ignore next\n */\nconst a = 1;",
      "// NOSONAR\nconst a = 1;",
      '/// <reference types="node" />\nconst a = 1;',
      "/** @jsx h */\nconst a = 1;",
    ],
    [
      "// The old code had an eslint-disable here.\nconst a = 1;",
      "// Ignore blank lines.\nconst a = 1;",
      "// eslint rules: see the handbook.\nconst a = 1;",
      "/* global state lives here */\nconst a = 1;",
      'const a = "// eslint-disable";',
      "const a = `// biome-ignore ${b}`;",
    ],
  ),
  testOff: source(
    "CTS-TEST-OFF",
    "a test that is switched off, or that switches the others off, is not allowed",
    "Make the test run and pass, or delete it when what it tests is gone. A test that needs a special machine belongs in its own file outside the test suite, run by its own command, where a missing tool is a failure.",
    [
      'test.skip("adds", () => {});',
      'describe.only("sums", () => {});',
      'import { test as check } from "bun:test";\ncheck.todo("adds");',
      'test.concurrent.skip("adds", () => {});',
      'test["skip"]("adds", () => {});',
      "const run = busy ? test.skip : test;",
      "const { skip } = test;",
      'import * as bun from "bun:test";\nbun.test.skip("adds", () => {});',
      'const check = test;\ncheck.skip("adds", () => {});',
      'test("adds", { skip: true }, () => {});',
      'xit("adds", () => {});',
    ],
    [
      'test("skip is a word", () => run());',
      'test.each([1, 2])("adds %d", () => run());',
      "const page = cursor.skip(10);",
      'import { test } from "#src/regex.ts";\ntest.only(1);',
      "function fit(size: number): number { return size; }\nfit(1);",
    ],
  ),
  emptyTest: source(
    "CTS-TEST-EMPTY",
    "this test passes whatever the project does",
    "Call the code it is about and compare what comes back with what you expect.",
    [
      'test("adds", () => {});',
      'test("adds", () => { expect(true).toBe(true); });',
      'it("adds", async () => { const total = 2; expect(1 + 1).toBe(2); });',
      'test.each([1, 2])("adds %d", () => expect("a").not.toBe("b"));',
    ],
    [
      'test("adds", () => { expect(add(1, 1)).toBe(2); });',
      'test("starts", () => start());',
      'test("reads", async () => { await read(); });',
      'describe("sums", () => { test("adds", () => checkSum(2)); });',
      'test("adds", checkSum);',
    ],
  ),
  relativeImport: source(
    "CTS-RELATIVE-IMPORT",
    "an import by relative path is not allowed",
    'Import through the package\'s own map: `"imports": { "#src/*": "./src/*" }` in package.json, one entry for each top folder, then `#src/file.ts`.',
    [
      'import { a } from "./a.ts";',
      'import type { A } from "../a.ts";',
      'export { a } from "./a.ts";',
      'import "./style.css";',
      'const a = await import("./a.ts");',
    ],
    ['import { a } from "#src/a.ts";', 'import { z } from "zod";', 'const path = "./a.ts";'],
  ),
  importPath: source(
    "CTS-IMPORT-PATH",
    "`import()` of a path that is worked out while running is not allowed; nothing can check what it loads",
    "Write the path as a plain string. To choose between modules, import each one by its own path and pick from a record.",
    ["const a = await import(name);", "const a = await import(`#src/${name}.ts`);"],
    ['const a = await import("#src/a.ts");'],
  ),
  dynamicCode: source(
    "CTS-DYNAMIC-CODE",
    "code that builds or changes code while it runs is not allowed; no check can follow it",
    "Instead of `Object.assign` build a new object with spread. Instead of `arguments` use a rest parameter. Instead of `eval`, `Function`, `Proxy`, `Reflect`, `Object.defineProperty` and prototypes write an ordinary function.",
    [
      "eval(text);",
      "const a = new Function(text);",
      "const a = new Proxy(target, {});",
      'const a = Reflect.get(target, "name");',
      "function f() { return arguments.length; }",
      "Object.assign(target, extra);",
      'Object.defineProperty(target, "name", {});',
      "const a = target.__proto__;",
    ],
    [
      "const a = { ...target, ...extra };",
      "const a = { arguments: [1] };",
      "const a = call.arguments;",
      "const { arguments: list } = call;",
      "const a = Object.entries(target);",
    ],
  ),
  idleLine: source(
    "CTS-IDLE-LINE",
    "this line does nothing; it was meant to do something, or a call is missing its brackets",
    "Finish what it was meant to do, or delete it.",
    ["const names = ['a'];\nnames.length;", "const stop = (): void => run();\nstop;", "f() === 2;"],
    ["names.push(1);", "void box.offsetHeight;", "isOpen && close();", '"use client";'],
  ),
  emptyCatch: source(
    "CTS-EMPTY-CATCH",
    "an empty `catch` is not allowed; the failure disappears and nobody learns of it",
    "Say in code what a failure means here: return a value, record it, or throw. If nothing can fail, remove the `try`.",
    [
      "try { run(); } catch {}",
      "try { run(); } catch (error) { /* ignore */ }",
      "try { run(); } catch { void 0; }",
      "try { run(); } catch (error) { error; }",
      "function f(): void { try { run(); } catch { return; } }",
      "void run().catch(() => undefined);",
      "await run().catch(() => {});",
    ],
    [
      "function f(): string | null { try { return run(); } catch { return null; } }",
      "try { run(); } catch (error) { report(error); }",
      "function f(): void { try { run(); } catch { return; } stop(); }",
      "const text = await run().catch(() => undefined);",
      "void run().catch(report);",
      "try { run(); } finally { stop(); }",
    ],
  ),
  plainThrow: source(
    "CTS-THROW",
    "only an error may be thrown; other values carry no stack and no type",
    'Throw an error: `throw new Error("what went wrong")`.',
    ['throw "failed";', "throw `failed ${name}`;", "throw { code: 1 };", 'throw "failed " + name;', "throw null;"],
    ['throw new Error("failed");', "try { run(); } catch (error) { stop(); throw error; }"],
  ),
  moduleState: source(
    "CTS-MODULE-STATE",
    "`let` at the top of a module is not allowed; everyone who imports the file shares and changes it",
    "Keep the value in a function or an object that is created and passed on.",
    ["export let count = 0;", "let count = 0;\nexport function next(): number { count += 1; return count; }"],
    ["export function count(): number { let total = 0; total += 1; return total; }", "let count = 0;\ncount += 1;"],
  ),
  selfCall: source(
    "CTS-SELF-CALL",
    "this function only calls itself, so it never ends",
    "Write what the function should do. If it was meant to call another function of the same name, import that one under its own name.",
    [
      "function size(list: string[]): number { return size(list); }",
      "const size = (list: string[]): number => size(list);",
      "class A { size(): number { return this.size(); } }",
    ],
    [
      "function sum(list: number[]): number { if (list.length === 0) return 0; return sum(list.slice(1)); }",
      "class A { size(): number { return size(); } }",
      "const size = (size: () => number): number => size();",
    ],
  ),
  looseSchema: source(
    "CTS-LOOSE-SCHEMA",
    "`z.any()` accepts everything and then switches the type check off",
    "Name the fields you use and their types. For a part you only pass on, use `z.unknown()`: whoever uses it must check it first.",
    ["const order = z.object({ lines: z.any() });"],
    ["const order = z.object({ lines: z.array(z.string()) });", "const order = z.object({ extra: z.unknown() });"],
  ),
  nameCase: source(
    "CTS-NAME-CASE",
    "this name is not written the way its kind is written",
    "Types and classes `LikeThis`, functions and variables `likeThis`, constants `LIKE_THIS` or `likeThis`. In a .tsx file a component is written `LikeThis`.",
    ["const order_count = 1;", "function LoadOrder(): void {}", "interface order_line { price: number }"],
    [
      "const orderCount = 1;",
      "const MAX_ORDERS = 5;",
      "interface OrderLine { price: number }",
      "export function GET(): void {}",
    ],
  ),
  emptyName: source(
    "CTS-EMPTY-NAME",
    "this name contains a word that fits everything (`data`, `result`, `value`, `item`, `info`, `temp`...), so it says nothing",
    "Name what it is: not `result` but `total`, `order` or `savedFile`; not `loadData` but `loadOrders`.",
    [
      "const result = add(1, 2);",
      "const userData = load();",
      "function handleItem(): void {}",
      "for (const item of orders) ship(item);",
      "function ship(data: Order): void {}",
    ],
    [
      "const total = add(1, 2);",
      "connect({ data() {} });",
      "class Page implements Field { value = 1; }",
      "const names = orders.map((item) => item.name);",
      "const { data } = await load();",
    ],
  ),
  questionName: source(
    "CTS-QUESTION-NAME",
    "a yes-or-no name has to read as a question, or nobody can tell what `true` means",
    "Start it with is, has, can, should, will, was, did, needs, allows or supports: not `open` but `isOpen`.",
    ["const open = true;", "const ready = count === 3;", "function show(visible: boolean): void {}"],
    ["const isOpen = true;", "const open = () => true;", "function show(isVisible: boolean): void {}"],
  ),
  unitName: source(
    "CTS-UNIT-NAME",
    "a length of time as a plain number, and the name does not say in what unit",
    "End the name with the unit: `timeoutMs`, `delaySeconds`.",
    ["const timeout = 5;", "function wait(delay: number): void {}"],
    ["const timeoutMs = 5;", "const timeout = startTimer();", "function wait(delay: Duration): void {}"],
  ),
  listName: source(
    "CTS-LIST-NAME",
    "this is a list of them, and the name says it is one",
    "Use the plural: `orders`, not `order`.",
    ["const order: Order[] = [];", "function ship(lateOrder: readonly Order[]): void {}"],
    ["const orders: Order[] = [];", "const pending: Order[] = [];", "const order = orders[0];"],
  ),
} as const satisfies Readonly<Record<string, SourceRule>>;

export const CHECK_RULES = {
  ...SOURCE_RULES,
  anyLeak: rule(
    "CTS-ANY-LEAK",
    "an unchecked `any` value is used here as if its type were known",
    "Hold it as `unknown` (`const body: unknown = JSON.parse(text)`) and decode it with a schema before using it.",
  ),
  forgottenPromise: rule(
    "CTS-FORGOTTEN-PROMISE",
    "this promise is started and forgotten; its failure reaches nobody and the code goes on too early",
    "Write `await` before it, or handle its failure with `.catch(...)`. Only work that must go on by itself and handles its own failures may be written `void run()`.",
  ),
  numberCondition: rule(
    "CTS-NUMBER-CONDITION",
    "0 counts as false here, so a real 0 is treated as if the number were missing",
    "Say what you mean: `count !== undefined`, `count !== 0`, or `count ?? 5` for a default.",
  ),
  changedInput: rule(
    "CTS-CHANGED-INPUT",
    "this changes a list that belongs to the caller, who does not expect it",
    "Make a new list and return it: `list.toSorted(...)`, `list.toReversed()`, `[...list, next]`. The caller then uses what you return.",
  ),
  objectText: rule(
    "CTS-OBJECT-TEXT",
    "this object has no text of its own, so it is printed as `[object Object]`",
    "Print the field you mean (`order.id`), or use `JSON.stringify`.",
  ),
  openSwitch: rule(
    "CTS-OPEN-SWITCH",
    "this `switch` does not say what happens in every case",
    "Add the missing cases. Use `default` only when everything else is really handled the same way.",
  ),
  testWithoutComparison: rule(
    "CTS-TEST-NO-COMPARISON",
    "this test runs the code and compares nothing, so it passes with a wrong answer",
    "Compare what comes back: `expect(total).toBe(3)`. If the point is that it fails or does not, say so: `await expect(run()).rejects.toThrow(...)` or `expect(() => run()).not.toThrow()`.",
  ),
  typeError: rule(
    "CTS-TSC",
    "type error under Conductor's strict compiler settings",
    "Fix the type error. Conductor's own compiler settings always apply and the project's tsconfig.json is not read; files of the project are imported as `#src/...`.",
  ),
  unsupportedFile: rule(
    "CTS-UNSUPPORTED-FILE",
    "JavaScript source files cannot be verified",
    "Rewrite the file in TypeScript (.ts or .tsx).",
  ),
  secret: rule(
    "CTS-SECRET",
    "this looks like a real key or password, and whoever reads the code can use it",
    "Take it out, read it from the environment, and replace the key where it was made: it is known from now on, also when a later commit removes it. An example is written so that nobody can take it for a real one, such as `sk-...`.",
  ),
  removedTest: rule(
    "CTS-TEST-REMOVED",
    "a test is gone, but what it tests is still there",
    "Put it back and make it pass. If the project should behave differently now, change what the test expects.",
  ),
  brokenOwnRule: rule(
    "CTS-OWN-RULE",
    "a rule in conductor.rules.json does not hold what it promises",
    "Its pattern has to match every bad example and none of the good ones. Correct the pattern or the examples.",
  ),
  gateChanged: rule(
    "CTS-GATE-CHANGED",
    "this change loosens what judges the project",
    "Leave it as it was. If the owner of the project wants it changed, the owner merges it, knowing that this check says no.",
  ),
  blindTest: rule(
    "CTS-TEST-BLIND",
    "the program was broken here on purpose, and every test still passed",
    "Write a test that fails when this line does the wrong thing: one for the value on each side of the border, or for the case this condition is about.",
  ),
  dirtyTree: rule(
    "CTS-DIRTY-TREE",
    "the working tree has changes that are not committed",
    "Commit every change, or remove it, so the checked files are exactly the committed tree.",
  ),
  noSourceFiles: rule(
    "CTS-NO-SOURCE-FILES",
    "the repository has no TypeScript source files to check",
    "Add the TypeScript sources to git; an empty check proves nothing.",
  ),
  notARepository: rule(
    "CTS-NOT-A-REPOSITORY",
    "the target is not a git repository",
    "Run the check on the root of a git repository.",
  ),
  noCommit: rule(
    "CTS-NO-COMMIT",
    "the repository has no commit to check",
    "Commit the sources first; the verdict is bound to a commit tree.",
  ),
  testsFailed: rule(
    "CTS-TESTS-FAILED",
    "the project's tests do not pass",
    "Conductor runs `bun test` on the committed files. Fix the code, or the test when the test is wrong.",
  ),
  noTests: rule(
    "CTS-NO-TESTS",
    "`bun test` ran no test, so nothing shows that this works",
    'Write tests in `test/` as `name.test.ts`, with `test` and `expect` from "bun:test", for what the project promises to do.',
  ),
  noEntry: rule(
    "CTS-NO-ENTRY",
    "nothing starts this project: only its tests reach the code",
    'Say in package.json how it is used, with a file that exists: a server or program has `"scripts": { "start": "bun src/main.ts" }`, a command line tool has `bin`, a library has `exports`. A page needs its `index.html`. Write the missing file too, and a test that really starts it.',
  ),
  packagesMissing: rule(
    "CTS-PACKAGES",
    "the declared packages are not installed here and could not be fetched, so the code was not judged yet",
    "Run `bun install` in the project and check again. If that fails too, declare only packages that exist, at versions that exist, and keep the lockfile in step with package.json.",
  ),
  checkerFailed: rule(
    "CTS-CHECKER-FAILED",
    "the Conductor checker failed to run",
    "This is a Conductor failure, not a code problem: report it with the message.",
  ),
} as const;
