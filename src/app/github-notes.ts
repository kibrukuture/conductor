import type { CheckDiagnostic } from "#src/capabilities/enforcement/index.ts";

function escaped(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function escapedField(text: string): string {
  return escaped(text).replaceAll(":", "%3A").replaceAll(",", "%2C");
}

/** The form in which GitHub shows a finding next to its line in the pull request. */
export function githubNote({ file, line, column, ruleId, message, fixRecipe }: CheckDiagnostic): string {
  const place = `file=${escapedField(file)},line=${line},col=${column},title=${escapedField(ruleId)}`;
  return `::error ${place}::${escaped(`${message}\n${fixRecipe}`)}`;
}
