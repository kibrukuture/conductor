import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseJson } from "#src/shared/core.ts";

/**
 * One run of an agent program, kept as files in a folder only Conductor can
 * reach: the prompt, the output, the process and the exit code. Nothing about a
 * run lives in memory, so a restarted Conductor follows it like the first one.
 */

const processRecordSchema = z.object({ pid: z.number(), started: z.string() });

export type ProcessRecord = z.infer<typeof processRecordSchema>;

export interface ProgramSpec {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly prompt: string;
  readonly limitMs: number;
}

export type ProgramState =
  | { readonly kind: "running" }
  /** It ended without an exit code: it was stopped, or the machine went down. */
  | { readonly kind: "lost" }
  | { readonly kind: "exited"; readonly code: number };

/** No run writes a file larger than this many 512-byte blocks (1 GiB), its own output included. */
const FILE_LIMIT_BLOCKS = 2_097_152;

/**
 * The exit code goes to a second name first, so a reader never sees it half
 * written. The alarm ends a program that outlives a Conductor that went away.
 */
const LAUNCH_SCRIPT = `ulimit -f ${FILE_LIMIT_BLOCKS}
dir="$1"; seconds="$2"; shift 2
/usr/bin/perl -e 'alarm shift; exec @ARGV or exit 127' "$seconds" "$@" < "$dir/prompt" > "$dir/output" 2> "$dir/errors"
echo "$?" > "$dir/exit.part"
mv "$dir/exit.part" "$dir/exit"`;

/** When the process with this id started, or null when there is none. A reused id has another start. */
function startOf(pid: number): string | null {
  const outcome = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  return outcome.stdout.toString().trim() || null;
}

function readProcess(dir: string): ProcessRecord | null {
  const path = join(dir, "process.json");
  if (!existsSync(path)) return null;
  const parsed = processRecordSchema.safeParse(parseJson(readFileSync(path, "utf8")));
  return parsed.success ? parsed.data : null;
}

export function startProgram(dir: string, spec: ProgramSpec): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "prompt"), spec.prompt, { mode: 0o600 });
  const seconds = String(Math.ceil(spec.limitMs / 1000));
  const child = Bun.spawn(["/bin/sh", "-c", LAUNCH_SCRIPT, "conductor-agent", dir, seconds, ...spec.command], {
    cwd: spec.cwd,
    env: { ...spec.env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    // Its own process group: it outlives a restart, and one signal stops all of it.
    detached: true,
  });
  child.unref();
  const processRecord: ProcessRecord = { pid: child.pid, started: startOf(child.pid) ?? "" };
  writeFileSync(join(dir, "process.part"), JSON.stringify(processRecord));
  renameSync(join(dir, "process.part"), join(dir, "process.json"));
}

export function readProgram(dir: string): ProgramState {
  const exitPath = join(dir, "exit");
  const readExit = (): ProgramState => ({ kind: "exited", code: Number(readFileSync(exitPath, "utf8").trim()) });
  if (existsSync(exitPath)) return readExit();
  const record = readProcess(dir);
  if (record && startOf(record.pid) === record.started) return { kind: "running" };
  // It may have ended between the two looks.
  return existsSync(exitPath) ? readExit() : { kind: "lost" };
}

/** Stops the program and everything it started. */
export function stopProgram(dir: string): void {
  const record = readProcess(dir);
  if (!record || startOf(record.pid) !== record.started) return;
  try {
    process.kill(-record.pid, "SIGKILL");
  } catch {
    // It ended by itself in the meantime.
  }
}

export function readOutput(dir: string): string {
  const path = join(dir, "output");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

const TAIL_BYTES = 512 * 1024;

/** The end of the output, cheap enough to read twice a second. */
export async function readOutputTail(dir: string): Promise<string> {
  const file = Bun.file(join(dir, "output"));
  if (!(await file.exists())) return "";
  return file.slice(Math.max(0, file.size - TAIL_BYTES)).text();
}

export function readErrors(dir: string): string {
  const path = join(dir, "errors");
  return existsSync(path) ? readFileSync(path, "utf8").trim().slice(-2000) : "";
}

/** When the program last wrote something. */
export function lastWriteAt(dir: string): number | null {
  const times = ["output", "errors", "prompt"]
    .map((name) => join(dir, name))
    .filter((path) => existsSync(path))
    .map((path) => statSync(path).mtimeMs);
  return times.length > 0 ? Math.max(...times) : null;
}
