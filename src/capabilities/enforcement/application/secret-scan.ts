import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { isKeyFile } from "#src/shared/closed-box/sandbox-profile.ts";
import { findSecrets } from "#src/shared/secret-shapes.ts";

/** Files are read in pieces of this size, so a very large one is searched too. */
const PIECE_BYTES = 8 * 1024 * 1024;
/** Longer than any credential, so none is lost where two pieces meet. */
const OVERLAP_BYTES = 8 * 1024;
/** Pictures, films, letters and archives are packed: a key in them is not readable text. */
const PACKED_FILE =
  /\.(?:png|jpe?g|gif|webp|avif|heic|ico|icns|mp[34]|m4a|wav|ogg|mov|webm|woff2?|ttf|otf|zip|gz|br|zst|7z|dmg|jar)$/i;

function finding(file: string, line: number, detail: string): CheckDiagnostic {
  const { id, message, fixRecipe } = CHECK_RULES.secret;
  return { ruleId: id, file, line, column: 1, message: `${message}: ${detail}`, fixRecipe };
}

/** One letter for each byte, so no character of several bytes can hide a key or cut one in two. */
function secretsIn(path: string, size: number): { readonly rule: string; readonly line: number }[] {
  const descriptor = openSync(path, "r");
  try {
    const found = new Map<string, number>();
    const piece = Buffer.alloc(Math.min(size, PIECE_BYTES));
    let lineCount = 1;
    for (let offset = 0; offset < size; offset += PIECE_BYTES - OVERLAP_BYTES) {
      const text = piece.toString("latin1", 0, readSync(descriptor, piece, 0, piece.length, offset));
      for (const { rule, index } of findSecrets(text)) {
        if (!found.has(rule)) found.set(rule, lineCount + text.slice(0, index).split("\n").length - 1);
      }
      if (offset + PIECE_BYTES >= size) break;
      lineCount += text.slice(0, PIECE_BYTES - OVERLAP_BYTES).split("\n").length - 1;
    }
    return [...found].map(([rule, line]) => ({ rule, line }));
  } finally {
    closeSync(descriptor);
  }
}

/** Every file that holds a key, whatever kind of file it is. The key itself is never repeated. */
export function scanSecrets(root: string, files: readonly string[]): CheckDiagnostic[] {
  return files.flatMap((file) => {
    if (isKeyFile(`/${file}`)) return [finding(file, 1, "a file of this name is made to hold keys")];
    if (PACKED_FILE.test(file)) return [];
    try {
      const stats = statSync(join(root, file), { throwIfNoEntry: false });
      if (!stats?.isFile() || stats.size === 0) return [];
      return secretsIn(join(root, file), stats.size).map(({ rule, line }) => finding(file, line, rule));
    } catch {
      // Nobody can say what it holds, so it is treated as if it held one.
      return [finding(file, 1, "the file cannot be read")];
    }
  });
}
