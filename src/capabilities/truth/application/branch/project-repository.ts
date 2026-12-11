import { realpathSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { scanSecrets } from "#src/capabilities/truth/application/git-policy.ts";
import { commitIdentityArgs, git } from "#src/capabilities/truth/application/plan-branch.ts";
import { ConductorError } from "#src/shared/core.ts";

/** Never part of a first commit, whether or not the project ignores them. */
const LOCAL_ONLY_PATHS = [".conductor/", "node_modules/", ".DS_Store", ".env", ".env.*", "!.env.example"] as const;

export interface ProjectRepositoryResult {
  /** True when Conductor made the first commit. */
  readonly isCreated: boolean;
  /** Files that look like they hold a secret. They stay on disk, uncommitted. */
  readonly secretPaths: readonly string[];
}

/**
 * Makes sure the project is a git repository with a commit, because every plan
 * works on a branch and is merged. A repository that has a commit is left
 * exactly as it is. Nothing is written into the project's own files: what must
 * not be committed goes into git's private exclude file.
 */
export async function ensureProjectRepository(root: string): Promise<ProjectRepositoryResult> {
  const topLevel = git(root, ["rev-parse", "--show-toplevel"]);
  const isRepository = topLevel.code === 0 && topLevel.stdout.length > 0;
  if (isRepository && realpathSync(topLevel.stdout) !== realpathSync(root)) {
    throw new ConductorError(
      "invalid_input",
      `${root} is inside the repository ${topLevel.stdout}; run Conductor from that folder`,
    );
  }
  if (!isRepository) must(root, ["init", "-q", "-b", "main"]);
  if (git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).code === 0) return { isCreated: false, secretPaths: [] };

  await exclude(root, LOCAL_ONLY_PATHS);
  const candidatePaths = must(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
    .split("\0")
    .filter((path) => path.length > 0);
  const secretPaths = [...new Set(scanSecrets(root, candidatePaths).map((finding) => finding.path))];
  // Escaped and anchored, so each line names exactly one file.
  await exclude(
    root,
    secretPaths.map((path) => `/${path.replace(/[\\*?[\]#! ]/g, "\\$&")}`),
  );
  for (const path of secretPaths) git(root, ["rm", "-q", "--cached", "--", path]);
  must(root, ["add", "--all"]);
  must(root, [...commitIdentityArgs(root), "commit", "-q", "--no-verify", "--allow-empty", "-m", "Start the project"]);
  return { isCreated: true, secretPaths };
}

async function exclude(root: string, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) return;
  const path = resolve(root, must(root, ["rev-parse", "--git-path", "info/exclude"]));
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `\n${lines.join("\n")}\n`);
}

function must(root: string, args: readonly string[]): string {
  const run = git(root, args);
  if (run.code !== 0) {
    throw new ConductorError("internal", `cannot prepare the project: git ${args.join(" ")}: ${run.stderr}`);
  }
  return run.stdout;
}
