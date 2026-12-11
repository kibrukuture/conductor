import { isRecord } from "#src/shared/core.ts";

/**
 * Whether a change to a protected file makes a check weaker, judged from the
 * file's text alone. Adding to a project is work, not weakening: a new file, a
 * new script, a new dependency or a stricter option is fine. Changing or
 * removing what already guarded the project is not.
 */

/** Options the `strict` family turns on, which a project may not turn back off. */
const STRICT_OPTIONS = [
  "alwaysStrict",
  "noImplicitAny",
  "noImplicitThis",
  "strictBindCallApply",
  "strictBuiltinIteratorReturn",
  "strictFunctionTypes",
  "strictNullChecks",
  "strictPropertyInitialization",
  "useUnknownInCatchVariables",
] as const;

/** Other options that only ever add checking. */
const ADDED_CHECKS = [
  "exactOptionalPropertyTypes",
  "noFallthroughCasesInSwitch",
  "noImplicitOverride",
  "noImplicitReturns",
  "noPropertyAccessFromIndexSignature",
  "noUncheckedIndexedAccess",
  "noUnusedLocals",
  "noUnusedParameters",
] as const;

/** Options that switch checking off when they are on. */
const DISABLING_OPTIONS = ["allowJs", "noCheck", "skipLibCheck"] as const;

function jsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = Bun.JSONC.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function recordAt(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const entry = source[key];
  return isRecord(entry) ? entry : {};
}

function textList(input: unknown): string[] {
  return Array.isArray(input) ? input.filter((entry): entry is string => typeof entry === "string") : [];
}

function weakenedPackage(before: Record<string, unknown>, after: Record<string, unknown>): string | null {
  const scriptsAfter = recordAt(after, "scripts");
  for (const [name, command] of Object.entries(recordAt(before, "scripts"))) {
    if (scriptsAfter[name] === undefined) return `script "${name}" was removed`;
    if (scriptsAfter[name] !== command) return `script "${name}" was changed`;
  }
  return null;
}

function hasStrictOption(options: Record<string, unknown>, name: string): boolean {
  return options[name] === undefined ? options["strict"] === true : options[name] === true;
}

function weakenedTsconfig(before: Record<string, unknown>, after: Record<string, unknown>): string | null {
  if (JSON.stringify(before["extends"]) !== JSON.stringify(after["extends"])) return `"extends" was changed`;
  const optionsBefore = recordAt(before, "compilerOptions");
  const optionsAfter = recordAt(after, "compilerOptions");
  for (const name of STRICT_OPTIONS) {
    if (hasStrictOption(optionsBefore, name) && !hasStrictOption(optionsAfter, name)) return `"${name}" was turned off`;
  }
  for (const name of ADDED_CHECKS) {
    if (optionsBefore[name] === true && optionsAfter[name] !== true) return `"${name}" was turned off`;
  }
  for (const name of DISABLING_OPTIONS) {
    if (optionsBefore[name] !== true && optionsAfter[name] === true) return `"${name}" was turned on`;
  }
  for (const key of ["include", "files"]) {
    const entriesAfter = textList(after[key]);
    const lost = textList(before[key]).find((entry) => !entriesAfter.includes(entry));
    if (lost !== undefined) return `"${lost}" was removed from "${key}"`;
  }
  if (before["include"] === undefined && before["files"] === undefined) {
    if (after["include"] !== undefined || after["files"] !== undefined) return "fewer files are included";
  }
  const excludedBefore = textList(before["exclude"]);
  const excludedPath = textList(after["exclude"]).find((entry) => !excludedBefore.includes(entry));
  return excludedPath === undefined ? null : `"${excludedPath}" was excluded`;
}

/** Why the new text is weaker than the old one, or null when it is not. */
export function gateWeakening(path: string, before: string | null, after: string | null): string | null {
  if (before === null || before === after) return null;
  if (after === null) return "the file was deleted";
  if (path !== "package.json" && path !== "tsconfig.json") return "the file was changed";
  const recordBefore = jsonRecord(before);
  if (!recordBefore) return null;
  const recordAfter = jsonRecord(after);
  if (!recordAfter) return "the file is no longer readable";
  return path === "package.json"
    ? weakenedPackage(recordBefore, recordAfter)
    : weakenedTsconfig(recordBefore, recordAfter);
}
