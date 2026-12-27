import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { linkAppPackages, linkProjectPackages } from "#src/capabilities/runs/application/work/worktree-path.ts";
import { ConductorError, ulid } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";
import { worktreesDir } from "#src/shared/state-dir.ts";

/**
 * Runs `work` in a folder that holds exactly one commit, next to the project's
 * packages, and removes the folder again. The owner's own folder may stand on
 * another branch and hold half-finished work, so it says nothing about a plan.
 */
export async function inCheckoutOf<T>(root: string, commit: string, work: (path: string) => Promise<T>): Promise<T> {
  const path = join(worktreesDir(root), "checkouts", ulid());
  mkdirSync(dirname(path), { recursive: true });
  linkProjectPackages(root);
  const git = (args: readonly string[]) =>
    Bun.spawnSync([...GIT, "-C", root, ...args], { stdout: "ignore", stderr: "pipe" });
  const added = git(["worktree", "add", "--quiet", "--detach", path, commit]);
  if (added.exitCode !== 0) {
    throw new ConductorError("internal", `cannot open ${commit.slice(0, 12)}: ${added.stderr.toString().trim()}`);
  }
  try {
    linkAppPackages(root, path);
    return await work(path);
  } finally {
    git(["worktree", "remove", "--force", path]);
    rmSync(path, { recursive: true, force: true });
    git(["worktree", "prune"]);
  }
}
