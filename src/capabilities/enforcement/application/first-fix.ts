import type { AppProgram } from "#src/capabilities/enforcement/application/compiler.ts";
import { reachOf } from "#src/capabilities/enforcement/application/file-reach.ts";
import type { CheckDiagnostic, FirstFix } from "#src/capabilities/enforcement/domain/verdict.ts";

/** Fewer files than this say nothing about a common cause. */
const MIN_FOLLOWERS = 2;

/**
 * One wrong type breaks every file that uses it. The file most of the other
 * broken files lead to is where to begin; the rest may go away by itself.
 */
export function findFirstFix(app: AppProgram, typeErrors: readonly CheckDiagnostic[]): FirstFix | null {
  const broken = new Set(typeErrors.map((error) => error.file));
  if (broken.size <= MIN_FOLLOWERS) return null;
  const followers = new Map<string, Set<string>>();
  for (const file of broken) {
    for (const reached of reachOf(file, app.targetsByFile)) {
      if (reached === file || !broken.has(reached)) continue;
      followers.set(reached, (followers.get(reached) ?? new Set()).add(file));
    }
  }
  const [first] = [...followers].toSorted(([, a], [, b]) => b.size - a.size);
  if (!first || first[1].size < MIN_FOLLOWERS) return null;
  const [file, files] = first;
  const line = typeErrors.find((error) => error.file === file)?.line ?? 1;
  return { file, line, findingCount: typeErrors.filter((error) => files.has(error.file)).length };
}
