import type { ProjectRepositoryResult } from "#src/capabilities/truth/index.ts";

/** What Conductor did in git before it started, in words for the owner. Empty when there was nothing to do. */
export function savedWorkLines(repository: ProjectRepositoryResult): string[] {
  const lines: string[] = [];
  const savedCount = repository.savedPaths.length;
  if (repository.isCreated) lines.push("This folder had no commit yet, so I made the first one.");
  if (savedCount > 0)
    lines.push(`Saved your ${savedCount} uncommitted ${savedCount === 1 ? "file" : "files"} in git first.`);
  if (repository.isApart)
    lines.push("They conflict with the version on GitHub, so this work starts from GitHub's version.");
  if (repository.unsavedReason) lines.push(`Left your uncommitted changes alone: ${repository.unsavedReason}.`);
  if (repository.secretPaths.length > 0) {
    lines.push(`Left out of it, because they look like they hold a secret: ${repository.secretPaths.join(", ")}`);
  }
  return lines;
}
