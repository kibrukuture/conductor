import { ConductorError } from "#src/shared/core.ts";
import { GIT_SETTINGS } from "#src/shared/git.ts";

export type ExternalFailure = "timeout" | "not-a-repository" | "command-failed";

/** A typed external failure, so a caller can retry a timeout but not a bad root. */
export class ExternalCommandError extends ConductorError {
  readonly command: string;
  readonly args: readonly string[];
  readonly failure: ExternalFailure;
  readonly detail: string;

  constructor(command: string, args: readonly string[], failure: ExternalFailure, detail: string) {
    super("internal", `${command} ${args.join(" ")} ${failure}: ${detail}`, { command, args, failure });
    this.command = command;
    this.args = args;
    this.failure = failure;
    this.detail = detail;
  }
}

export interface ExternalResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export function runExternalSync(
  command: string,
  args: readonly string[],
  options: { cwd?: string | undefined; timeoutMs?: number | undefined } = {},
): ExternalResult {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const outcome = Bun.spawnSync([command, ...args], {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL" as const,
  });
  return {
    code: outcome.exitCode ?? -1,
    stdout: outcome.stdout.toString(),
    stderr: outcome.stderr.toString(),
    timedOut: outcome.exitCode === null,
  };
}

/** A command that must succeed: a timeout and a non-zero exit are typed failures. */
export function runExternal(
  command: string,
  args: readonly string[],
  options: { cwd?: string | undefined; timeoutMs?: number | undefined } = {},
): string {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const outcome = runExternalSync(command, args, { ...options, timeoutMs });
  if (outcome.timedOut) {
    throw new ExternalCommandError(command, args, "timeout", `killed after ${timeoutMs}ms`);
  }
  if (outcome.code !== 0) {
    throw new ExternalCommandError(
      command,
      args,
      "command-failed",
      outcome.stderr.trim() || outcome.stdout.trim() || `exit ${outcome.code}`,
    );
  }
  return outcome.stdout.trim();
}

/** A root outside a repository is a typed, fast failure rather than a slow gh call. */
export function assertRepository(root: string, timeoutMs = 10_000): void {
  const args = [...GIT_SETTINGS, "-C", root, "rev-parse", "--is-inside-work-tree"];
  const outcome = runExternalSync("git", args, { cwd: root, timeoutMs });
  if (outcome.timedOut) throw new ExternalCommandError("git", args, "timeout", `killed after ${timeoutMs}ms`);
  if (outcome.code !== 0 || outcome.stdout.trim() !== "true") {
    throw new ExternalCommandError("git", args, "not-a-repository", outcome.stderr.trim());
  }
}
