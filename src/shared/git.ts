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
