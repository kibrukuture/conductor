/**
 * Settings for every git command of Conductor. The project's own settings name
 * programs that git starts by itself, hooks and a file watcher; they would run
 * outside the sandbox, as the owner.
 */
export const GIT_SETTINGS: readonly string[] = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/** How every git command of Conductor begins. */
export const GIT: readonly string[] = ["git", ...GIT_SETTINGS];

export interface GitRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function runGit(root: string, args: readonly string[]): GitRun {
  const run = Bun.spawnSync([...GIT, "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, stdout: run.stdout.toString().trim(), stderr: run.stderr.toString().trim() };
}

/** What a git command prints, or null when it fails. */
export function gitText(root: string, args: readonly string[]): string | null {
  const run = runGit(root, args);
  return run.code === 0 ? run.stdout : null;
}

export function isRepository(root: string): boolean {
  return gitText(root, ["rev-parse", "--is-inside-work-tree"]) === "true";
}

export function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return runGit(root, ["merge-base", "--is-ancestor", ancestor, descendant]).code === 0;
}

export interface WorktreeEntry {
  readonly path: string;
  readonly branch: string | null;
}

/** Every checkout of a repository and the branch it stands on. */
export function worktreeEntries(root: string): WorktreeEntry[] {
  const text = gitText(root, ["worktree", "list", "--porcelain"]) ?? "";
  const entries: WorktreeEntry[] = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n").filter((line) => line.length > 0);
    const pathLine = lines.find((line) => line.startsWith("worktree "));
    if (!pathLine) continue;
    const branchLine = lines.find((line) => line.startsWith("branch "));
    entries.push({
      path: pathLine.slice("worktree ".length),
      branch: branchLine ? branchLine.slice("branch ".length) : null,
    });
  }
  return entries;
}
