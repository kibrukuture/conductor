import { asRecord } from "#src/shared/core.ts";

/**
 * Whether a change to a protected file makes a check weaker, judged from the
 * file's text alone. Adding to a project is work, not weakening: a new file, a
 * new script, a new dependency or a stricter option is fine. Changing or
 * removing what already guarded the project is not.
 */

function jsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = Bun.JSONC.parse(text);
    return asRecord(parsed);
  } catch {
    return null;
  }
}

function recordAt(source: Record<string, unknown>, key: string): Record<string, unknown> {
  const entry = source[key];
  return asRecord(entry) ?? {};
}

function weakenedPackage(before: Record<string, unknown>, after: Record<string, unknown>): string | null {
  const scriptsAfter = recordAt(after, "scripts");
  for (const [name, command] of Object.entries(recordAt(before, "scripts"))) {
    if (scriptsAfter[name] === undefined) return `script "${name}" was removed`;
    if (scriptsAfter[name] !== command) return `script "${name}" was changed`;
  }
  return null;
}

/** Why the new text is weaker than the old one, or null when it is not. */
export function gateWeakening(path: string, before: string | null, after: string | null): string | null {
  if (before === null || before === after) return null;
  if (after === null) return "the file was deleted";
  if (path !== "package.json") return "the file was changed";
  const recordBefore = jsonRecord(before);
  if (!recordBefore) return null;
  const recordAfter = jsonRecord(after);
  if (!recordAfter) return "the file is no longer readable";
  return weakenedPackage(recordBefore, recordAfter);
}
