import { lstatSync } from "node:fs";
import { join } from "node:path";
import { missingPackages } from "#src/capabilities/enforcement/application/package-install.ts";
import { sortFiles } from "#src/capabilities/enforcement/application/target-tree.ts";
import { CHECK_RULES } from "#src/capabilities/enforcement/domain/rule-catalog.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { GIT } from "#src/shared/git.ts";

export interface WorkFiles {
  readonly files: readonly string[];
  readonly sourceFiles: readonly string[];
  readonly diagnostics: readonly CheckDiagnostic[];
  /** Whether all declared packages are installed. Without them the types of the code mean nothing. */
  readonly hasPackages: boolean;
}

const MOST_NAMED = 8;
function notInstalled(names: readonly string[]): CheckDiagnostic {
  const { id, message, fixRecipe } = CHECK_RULES.packagesMissing;
  const named = names.slice(0, MOST_NAMED).join(", ");
  const others = names.length > MOST_NAMED ? ` and ${names.length - MOST_NAMED} more` : "";
  return { ruleId: id, file: "package.json", line: 1, column: 1, message: `${message}: ${named}${others}`, fixRecipe };
}

/**
 * The project as it lies in the folder now, saved or not: every file git knows
 * or would add. What git leaves out is no part of the project.
 */
export function readWorkFiles(root: string): WorkFiles | null {
  const listing = Bun.spawnSync(
    [...GIT, "-C", root, "ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate", "-z"],
    { stdout: "pipe", stderr: "ignore" },
  );
  if (listing.exitCode !== 0) return null;
  const entries = listing.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .flatMap((path) => {
      const stats = lstatSync(join(root, path), { throwIfNoEntry: false });
      return stats && !stats.isDirectory() ? [{ path, isLink: stats.isSymbolicLink() }] : [];
    });
  const sorted = sortFiles(entries);
  const missing = missingPackages(root, sorted.files);
  if (missing.length === 0) return { ...sorted, hasPackages: true };
  return { ...sorted, diagnostics: [...sorted.diagnostics, notInstalled(missing)], hasPackages: false };
}
