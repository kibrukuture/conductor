/**
 * The Conductor TS rules. Each rule has one fixed message and one fix recipe,
 * so a repair prompt always says what to write instead, never only what failed.
 */
export interface CheckRule {
  readonly id: string;
  readonly message: string;
  readonly fixRecipe: string;
}

function rule(id: string, message: string, fixRecipe: string): CheckRule {
  return { id, message, fixRecipe };
}

export const CHECK_RULES = {
  as: rule(
    "CTS-AS",
    "type assertion with `as` is not allowed",
    "Decode unknown data with a schema (zod safeParse) or narrow it with a type guard; `as const` is the only allowed form.",
  ),
  angle: rule(
    "CTS-ANGLE",
    "angle-bracket type assertion `<T>value` is not allowed",
    "Decode unknown data with a schema or narrow it with a type guard instead of asserting its type.",
  ),
  nonNull: rule(
    "CTS-NONNULL",
    "non-null assertion `!` is not allowed",
    "Handle the null or undefined case explicitly: check it, throw a named error, or return early.",
  ),
  any: rule("CTS-ANY", "the `any` type is not allowed", "Use `unknown` and narrow it, or write the precise type."),
  tsDirective: rule(
    "CTS-TS-DIRECTIVE",
    "a TypeScript suppression comment is not allowed",
    "Remove the @ts-ignore / @ts-expect-error / @ts-nocheck comment and fix the type error it hides.",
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
