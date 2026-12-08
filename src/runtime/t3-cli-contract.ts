import type { Database } from "bun:sqlite";
import { audit } from "#src/engine/domain.ts";

/** The observed shape of the T3 CLI contract at one moment. */
export interface T3CliCheck {
  readonly command: string;
  readonly version: string | null;
  readonly threadId: string | null;
  readonly isJsonOk: boolean;
  readonly output: string | null;
  readonly error: string | null;
  readonly checkedAt: number;
}

function run(command: string, args: readonly string[]): { code: number; stdout: string; stderr: string } {
  const outcome = Bun.spawnSync([command, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    code: outcome.exitCode,
    stdout: outcome.stdout.toString().trim(),
    stderr: outcome.stderr.toString().trim(),
  };
}

/**
 * The T3 adapter reads `t3 thread show --json`. A CLI change can break that
 * silently, so the contract is checked explicitly: version first, then one
 * real thread read whose JSON must parse.
 */
export function checkT3Cli(options: { now: number; command?: string; threadId?: string | null }): T3CliCheck {
  const command = options.command ?? "t3";
  const versionRun = run(command, ["--version"]);
  const version = versionRun.code === 0 && versionRun.stdout ? (versionRun.stdout.split("\n")[0] ?? null) : null;
  if (!options.threadId) {
    return {
      command,
      version,
      threadId: null,
      isJsonOk: true,
      output: null,
      error: version === null ? versionRun.stderr || `${command} --version exited ${versionRun.code}` : null,
      checkedAt: options.now,
    };
  }
  const threadRun = run(command, ["thread", "show", options.threadId, "--json"]);
  let isJsonOk = false;
  let error: string | null = null;
  if (threadRun.code !== 0) {
    error = threadRun.stderr || `${command} thread show exited ${threadRun.code}`;
  } else {
    try {
      JSON.parse(threadRun.stdout);
      isJsonOk = true;
    } catch (parseError) {
      error = `unparseable thread JSON: ${String(parseError)}`;
    }
  }
  return {
    command,
    version,
    threadId: options.threadId,
    isJsonOk,
    output: threadRun.stdout.slice(0, 4000) || null,
    error,
    checkedAt: options.now,
  };
}

/** Stores the contract observation where a later reader can compare it. */
export function recordT3CliCheck(db: Database, check: T3CliCheck, now: number): void {
  audit(db, now, "system", "t3.contract_checked", "runtime", "t3code", undefined, {
    command: check.command,
    version: check.version,
    threadId: check.threadId,
    isJsonOk: check.isJsonOk,
    error: check.error,
  });
}
