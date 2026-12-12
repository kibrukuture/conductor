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
 * fails the build, and the agent's prompt is generated from this list.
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
    "For outside data use a schema (zod safeParse). For a filter or a small check leave the return type out: TypeScript works out a true predicate by itself. Instead of an assertion function, return the checked value or throw.",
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
    ["// @ts-ignore\nconst a = 1;", "/* @ts-expect-error */\nconst a = 1;", "// @ts-nocheck\nconst a = 1;"],
    ["// mentions @ts-ignore in prose\nconst a = 1;", 'const note = "// @ts-ignore";'],
  ),
} as const satisfies Readonly<Record<string, SourceRule>>;

export const CHECK_RULES = {
  ...SOURCE_RULES,
  anyLeak: rule(
    "CTS-ANY-LEAK",
    "an unchecked `any` value is used here as if its type were known",
    "Hold it as `unknown` (`const body: unknown = JSON.parse(text)`) and decode it with a schema before using it.",
  ),
  typeError: rule(
    "CTS-TSC",
    "type error under Conductor's strict compiler settings",
    "Fix the type error. The target's own tsconfig strictness flags are ignored; Conductor's strict set always applies.",
  ),
  unsupportedFile: rule(
    "CTS-UNSUPPORTED-FILE",
    "JavaScript source files cannot be verified",
    "Rewrite the file in TypeScript (.ts or .tsx).",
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
  packagesMissing: rule(
    "CTS-PACKAGES",
    "the declared packages could not be installed",
    "Declare only packages that exist, at versions that exist, and keep the lockfile in step with package.json.",
  ),
  checkerFailed: rule(
    "CTS-CHECKER-FAILED",
    "the Conductor checker failed to run",
    "This is a Conductor failure, not a code problem: report it with the message.",
  ),
} as const;
