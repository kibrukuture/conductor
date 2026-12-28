import type { CheckRule } from "#src/capabilities/enforcement/domain/rule-catalog.ts";

/** The files of a small project: each path with its text. */
export type ProjectExample = Readonly<Record<string, string>>;

/** A rule on how the files of a project depend on each other and what they are called. */
export interface ProjectRule extends CheckRule {
  readonly badExamples: readonly ProjectExample[];
  readonly goodExamples: readonly ProjectExample[];
}

const READ_A = 'import { a } from "#src/a.ts";\nexport const b = a;\n';
const A = "export const a = 1;\n";
const SUM_OF =
  "function sumOf(all: readonly number[]): number {\n  let sum = 0;\n  for (const one of all) if (one > 0) sum += one * 2;\n  console.log(`sum ${sum}`);\n  return Math.round(sum * 100) / 100;\n}\n";

/**
 * The rules read from all files together. They apply to every project, with
 * Conductor's own first. There is no limit on how many files a folder holds or
 * how deep it lies: a number says nothing about whether code belongs together.
 */
export const PROJECT_RULES = {
  importCycle: {
    id: "CTS-IMPORT-CYCLE",
    message: "these files import each other in a circle, so none can be read, tested or changed alone",
    fixRecipe:
      "Move what both sides need into a file of its own that imports neither, or pass it in as a parameter. One direction must go.",
    badExamples: [
      {
        "src/a.ts": 'import { b } from "#src/b.ts";\nexport const a = () => b;\n',
        "src/b.ts": 'import { a } from "#src/a.ts";\nexport const b = () => a;\n',
      },
      {
        "src/a.ts": 'import { b } from "#src/b.ts";\nexport const a = () => b;\n',
        "src/b.ts": 'export { c as b } from "#src/c.ts";\n',
        "src/c.ts": 'import type { a } from "#src/a.ts";\nexport const c = (next: typeof a) => next;\n',
      },
    ],
    goodExamples: [{ "src/a.ts": A, "src/b.ts": READ_A, "src/c.ts": 'export { a } from "#src/a.ts";\n' }],
  },
  domainImport: {
    id: "CTS-DOMAIN-IMPORT",
    message: "code in a capability's `domain` folder may only import from that same folder",
    fixRecipe:
      "The domain holds the rules of the subject and knows nothing around it. Pass in what it needs, or move this code to the capability's `application` folder.",
    badExamples: [
      {
        "src/a.ts": A,
        "src/capabilities/orders/domain/b.ts": READ_A,
      },
    ],
    goodExamples: [
      {
        "src/capabilities/orders/domain/a.ts": A,
        "src/capabilities/orders/domain/b.ts":
          'import { a } from "#src/capabilities/orders/domain/a.ts";\nexport const b = a;\n',
      },
    ],
  },
  adapterImport: {
    id: "CTS-ADAPTER-IMPORT",
    message: "a capability's `application` code may not import its `adapters`",
    fixRecipe:
      "Let the application name what it needs as a type and take it as a parameter; the app that starts everything hands in the adapter.",
    badExamples: [
      {
        "src/capabilities/orders/adapters/a.ts": A,
        "src/capabilities/orders/application/b.ts":
          'import { a } from "#src/capabilities/orders/adapters/a.ts";\nexport const b = a;\n',
      },
    ],
    goodExamples: [
      {
        "src/capabilities/orders/application/a.ts": A,
        "src/capabilities/orders/adapters/b.ts":
          'import { a } from "#src/capabilities/orders/application/a.ts";\nexport const b = a;\n',
      },
    ],
  },
  capabilityEntry: {
    id: "CTS-CAPABILITY-ENTRY",
    message: "one capability reaches past the `index.ts` of another",
    fixRecipe:
      "Import from the capability's `index.ts`. If what you need is not there, export it there by name; what it does not export is its own business and may change.",
    badExamples: [
      {
        "src/capabilities/orders/a.ts": A,
        "src/capabilities/orders/index.ts": 'export { a } from "#src/capabilities/orders/a.ts";\n',
        "src/capabilities/bills/b.ts": 'import { a } from "#src/capabilities/orders/a.ts";\nexport const b = a;\n',
      },
    ],
    goodExamples: [
      {
        "src/capabilities/orders/a.ts": A,
        "src/capabilities/orders/index.ts": 'export { a } from "#src/capabilities/orders/a.ts";\n',
        "src/capabilities/bills/b.ts": 'import { a } from "#src/capabilities/orders/index.ts";\nexport const b = a;\n',
      },
    ],
  },
  sharedImport: {
    id: "CTS-SHARED-IMPORT",
    message: "code in `src/shared` may only import from `src/shared`",
    fixRecipe:
      "Everything may use shared code, so it must know none of its users. Pass in what it needs, or move this code to the part it belongs to.",
    badExamples: [{ "src/a.ts": A, "src/shared/b.ts": READ_A }],
    goodExamples: [
      {
        "src/shared/a.ts": A,
        "src/shared/b.ts": 'import { a } from "#src/shared/a.ts";\nexport const b = a;\n',
        "src/c.ts": 'import { a } from "#src/shared/a.ts";\nexport const c = a;\n',
      },
    ],
  },
  testImport: {
    id: "CTS-TEST-IMPORT",
    message: "code that ships may not import test code",
    fixRecipe: "Move what both need into `src`, and let the test import it from there.",
    badExamples: [
      { "test/a.ts": A, "src/b.ts": 'import { a } from "#test/a.ts";\nexport const b = a;\n' },
      { "src/a.test.ts": A, "src/b.ts": 'import { a } from "#src/a.test.ts";\nexport const b = a;\n' },
    ],
    goodExamples: [{ "src/a.ts": A, "test/b.ts": READ_A, "src/b.test.ts": READ_A }],
  },
  copiedFunction: {
    id: "CTS-COPIED-FUNCTION",
    message: "this function does word for word what another one does, so a fix to one leaves the other wrong",
    fixRecipe:
      "Keep one, export it from the file it belongs to, and call it from both places. Changing a name to make them differ is no fix.",
    badExamples: [
      { "src/a.ts": `export ${SUM_OF}`, "src/b.ts": `export ${SUM_OF}` },
      {
        "src/a.ts": `${SUM_OF}export const a = { sumOf, ${SUM_OF.replace("function ", "").trim().replace("sumOf", "sumAgain")} };\n`,
      },
    ],
    goodExamples: [
      { "src/a.ts": `export ${SUM_OF}`, "src/b.ts": `export ${SUM_OF.replace("> 0", "< 0")}` },
      { "src/a.ts": `export ${SUM_OF}`, "src/b.test.ts": `export ${SUM_OF}` },
      { "src/a.ts": "export const a = () => [1];\n", "src/b.ts": "export const b = () => [1];\n" },
    ],
  },
  unusedExport: {
    id: "CTS-UNUSED-EXPORT",
    message: "nothing uses this, in its own file or any other",
    fixRecipe: "Delete it. If something was meant to call it, call it there.",
    badExamples: [
      { "src/a.ts": `${A}export const spare = 2;\n`, "src/b.ts": READ_A },
      {
        "src/a.ts": `${A}export function round(x: number): number {\n  return Math.round(x);\n}\n`,
        "src/b.ts": READ_A,
      },
    ],
    goodExamples: [
      {
        "src/a.ts": `${A}export const next = a + 1;\nexport const last = next;\n`,
        "src/b.ts": 'import { a, last } from "#src/a.ts";\nexport const b = a + last;\n',
      },
      {
        "src/a.ts": `${A}export const c = 2;\n`,
        "src/b.ts": 'import * as all from "#src/a.ts";\nexport const b = all;\n',
      },
      { "src/page.ts": `${A}export const metadata = 2;\n` },
    ],
  },
  spareFile: {
    id: "CTS-SPARE-FILE",
    message: "nobody imports this file, and nothing names it, so it never runs",
    fixRecipe: "Delete it. If something was meant to use it, import it there.",
    badExamples: [
      {
        "package.json": '{ "main": "./src/a.ts", "imports": { "#src/*": "./src/*" } }',
        "src/a.ts": A,
        "src/left.ts": "export const left = 1;\n",
      },
    ],
    goodExamples: [
      {
        "package.json": '{ "main": "./src/a.ts", "scripts": { "tidy": "bun src/tidy.ts" } }',
        "src/a.ts": A,
        "src/tidy.ts": "console.log(1);\n",
      },
      {
        "package.json": '{ "main": "./src/a.ts" }',
        "src/a.ts": 'export const start = (): Worker => new Worker(new URL("./far.ts", import.meta.url));\n',
        "src/far.ts": "console.log(1);\n",
      },
      { "src/a.ts": A, "src/page.ts": "export const metadata = 2;\n" },
    ],
  },
  testOnlyExport: {
    id: "CTS-TEST-ONLY",
    message: "only tests use this, so the program never runs it",
    fixRecipe: "Call it where the program needs it, or delete it together with its tests.",
    badExamples: [
      {
        "src/a.ts": `${A}export const spare = 2;\n`,
        "src/b.ts": READ_A,
        "test/a.test.ts":
          'import { expect, test } from "bun:test";\nimport { spare } from "#src/a.ts";\ntest("is two", () => { expect(spare).toBe(2); });\n',
      },
    ],
    goodExamples: [
      {
        "src/a.ts": `${A}export const next = a + 1;\nexport const last = next;\n`,
        "src/b.ts": 'import { a, last } from "#src/a.ts";\nexport const b = a + last;\n',
        "test/a.test.ts":
          'import { expect, test } from "bun:test";\nimport { next } from "#src/a.ts";\ntest("is two", () => { expect(next).toBe(2); });\n',
      },
    ],
  },
  grabBag: {
    id: "CTS-GRAB-BAG",
    message: "a file or folder with this name holds whatever nobody found a place for",
    fixRecipe:
      "Name it after what is in it (`date-format.ts`, `retry.ts`). If it holds several things, split it, one file for each.",
    badExamples: [{ "src/utils.ts": A }, { "src/helpers/a.ts": A }, { "test/common.ts": A }, { "lib/a.ts": A }],
    goodExamples: [{ "src/date-format.ts": A, "src/retry.ts": "export const retry = 1;\n" }],
  },
  fileName: {
    id: "CTS-FILE-NAME",
    message:
      "a source file's path may not contain capital letters; a path in the wrong case works on a Mac and fails on a server",
    fixRecipe:
      "Use small letters with dashes: `todo-list.tsx`, not `TodoList.tsx`. What the file exports keeps its name.",
    badExamples: [{ "src/TodoList.ts": A }, { "src/Orders/a.ts": A }],
    goodExamples: [{ "src/todo-list.ts": A, "src/[id]/a.ts": A, "src/_layout.ts": A }],
  },
} as const satisfies Readonly<Record<string, ProjectRule>>;
