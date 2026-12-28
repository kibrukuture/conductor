import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { withoutSecrets } from "#src/shared/secret-shapes.ts";

/** A line longer than this was not written to be read. */
const LONGEST_LINE = 200;

function linesOf(root: string, file: string): readonly string[] {
  try {
    return readFileSync(join(root, file), "utf8").split("\n");
  } catch {
    // A finding can be about a file that is gone.
    return [];
  }
}

/** Puts the line itself next to each finding, so nobody has to open the file to see what is meant. */
export function withCodeLines(root: string, diagnostics: readonly CheckDiagnostic[]): CheckDiagnostic[] {
  const files = new Map<string, readonly string[]>();
  return diagnostics.map((diagnostic) => {
    const { file, line, ruleId } = diagnostic;
    if (!/\.tsx?$/.test(file) || ruleId === CHECK_RULES.secret.id) return diagnostic;
    const lines = files.get(file) ?? linesOf(root, file);
    files.set(file, lines);
    const code = withoutSecrets(lines[line - 1] ?? "").trimEnd();
    return code && code.length <= LONGEST_LINE ? { ...diagnostic, code } : diagnostic;
  });
}
