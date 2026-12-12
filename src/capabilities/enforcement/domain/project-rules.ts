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
