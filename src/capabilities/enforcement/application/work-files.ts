import { lstatSync } from "node:fs";
import { join } from "node:path";
import { sortFiles } from "#src/capabilities/enforcement/application/target-tree.ts";
import type { CheckDiagnostic } from "#src/capabilities/enforcement/domain/verdict.ts";
import { GIT } from "#src/shared/git.ts";

export interface WorkFiles {
  readonly files: readonly string[];
  readonly sourceFiles: readonly string[];
  readonly diagnostics: readonly CheckDiagnostic[];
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
  return sortFiles(entries);
}
