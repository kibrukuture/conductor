import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { asRecord, ConductorError, parseJson, unknownList } from "#src/shared/core.ts";

/**
 * Records a command with asciinema, renders the cast to a GIF with agg and
 * encodes that GIF to MP4 with ffmpeg. Everything is local; nothing is uploaded.
 * A cast without terminal output, or a clip outside the evidence window, is a
 * capture failure.
 */

export interface TerminalCaptureOptions {
  readonly command: string;
  readonly outputDir: string;
  /** Working directory for the recorded command. Defaults to outputDir. */
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly cols?: number;
  readonly rows?: number;
  readonly title?: string;
  readonly timeoutMs?: number;
}

export interface TerminalCapture {
  readonly castPath: string;
  readonly castSha256: string;
  readonly gifPath: string;
  readonly gifSha256: string;
  readonly videoPath: string;
  readonly videoSha256: string;
  readonly videoBytes: number;
  /** How long asciinema ran the command. */
  readonly commandDurationMs: number;
  /** How long the encoded clip lasts. */
  readonly durationMs: number;
  readonly events: number;
  readonly outputEvents: number;
  readonly exitCode: number | null;
  readonly command: string;
  readonly versions: { readonly asciinema: string; readonly agg: string; readonly ffmpeg: string };
}

export interface CastReplay {
  readonly version: number;
  readonly events: number;
  readonly outputEvents: number;
  readonly output: string;
  readonly exitCode: number | null;
}

const MIN_DURATION_MS = 1_000;
const MAX_DURATION_MS = 45 * 60_000;

function executable(name: string): string {
  const path = Bun.which(name);
  if (!path) throw new ConductorError("internal", `${name} is not installed or not on PATH`);
  return path;
}

async function spawnText(
  argv: readonly string[],
  options: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn([...argv], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  let hasTimedOut = false;
  const timer =
    options.timeoutMs === undefined
      ? null
      : setTimeout(() => {
          hasTimedOut = true;
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }, options.timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const exitCode = await child.exited;
  if (timer) clearTimeout(timer);
  if (hasTimedOut) {
    throw new ConductorError("internal", `${argv[0]} timed out after ${options.timeoutMs}ms`);
  }
  return { stdout, stderr, exitCode };
}

/** The asciicast must be v3 with a terminal header. */
function readCastHeader(text: string, path: string): { version: number } {
  const first = text.split("\n")[0] ?? "";
  const header: unknown = JSON.parse(first);
  const headerRecord = asRecord(header);
  if (headerRecord?.["version"] !== 3 || !asRecord(headerRecord["term"])) {
    throw new ConductorError("internal", `not an asciicast v3 recording: ${path}`);
  }
  return { version: 3 };
}

/** Parses a v3 cast: event count, concatenated output and the exit status. */
export function replayCast(path: string): CastReplay {
  const text = readFileSync(path, "utf8");
  const { version } = readCastHeader(text, path);
  let events = 0;
  let outputEvents = 0;
  let output = "";
  let exitCode: number | null = null;
  for (const line of text.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const event = unknownList(JSON.parse(trimmed));
    if (event.length < 3) continue;
    const code = event[1];
    const payload = event[2];
    events++;
    if (code === "o" && typeof payload === "string") {
      outputEvents++;
      output += payload;
    }
    if (code === "x" && typeof payload === "string") {
      const parsed = Number.parseInt(payload, 10);
      exitCode = Number.isNaN(parsed) ? null : parsed;
    }
  }
  return { version, events, outputEvents, output, exitCode };
}

/** A clip shorter than a second or longer than 45 minutes is not evidence. */
export function assertVideoDurationMs(durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) {
    throw new ConductorError(
      "internal",
      `terminal video is ${durationMs}ms; keep it between ${MIN_DURATION_MS}ms and ${MAX_DURATION_MS}ms`,
    );
  }
}

async function digest(path: string): Promise<string> {
  return new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
}

async function versionOf(command: string, args: readonly string[]): Promise<string> {
  const { stdout, stderr, exitCode } = await spawnText([command, ...args]);
  if (exitCode !== 0) return "unknown";
  return (stdout || stderr).split("\n")[0]?.trim() ?? "unknown";
}

async function probeDurationMs(path: string): Promise<number> {
  const { stdout, exitCode } = await spawnText([
    executable("ffprobe"),
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=nw=1:nk=1",
    path,
  ]);
  if (exitCode !== 0) throw new ConductorError("internal", `ffprobe could not read ${path}`);
  const seconds = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(seconds)) throw new ConductorError("internal", `ffprobe returned no duration for ${path}`);
  return Math.round(seconds * 1000);
}

/**
 * The fixed environment keeps the recording reproducible: one terminal type,
 * one shell identity, UTC and C collation. Callers add what the command needs.
 */
export function terminalEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(process.env)) {
    if (entry !== undefined) env[key] = entry;
  }
  return { ...env, TERM: "xterm-256color", SHELL: "/bin/sh", TZ: "UTC", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", ...extra };
}

export async function recordTerminal(options: TerminalCaptureOptions): Promise<TerminalCapture> {
  if (!options.command.trim()) throw new ConductorError("invalid_input", "terminal recording needs a command");
  const outputDir = resolve(options.outputDir);
  mkdirSync(outputDir, { recursive: true });
  const castPath = join(outputDir, "terminal.cast");
  const gifPath = join(outputDir, "terminal.gif");
  const videoPath = join(outputDir, "terminal.mp4");
  const asciinemaPath = executable("asciinema");
  const asciinemaOutput = await spawnText([asciinemaPath, "--version"], { timeoutMs: 5_000 });
  const asciinemaVersion = Number.parseInt(/(\d+)\./.exec(asciinemaOutput.stdout)?.[1] ?? "0", 10);
  if (!Number.isFinite(asciinemaVersion) || asciinemaVersion < 3) {
    throw new ConductorError(
      "internal",
      `asciinema 3 or newer is required; found ${asciinemaOutput.stdout.trim() || "unknown"}`,
    );
  }
  const aggPath = executable("agg");
  const ffmpegPath = executable("ffmpeg");
  const env = terminalEnv(options.env);
  const timeoutMs = options.timeoutMs ?? 120_000;
  const commandStarted = performance.now();

  const asciinemaRun = await spawnText(
    [
      asciinemaPath,
      "rec",
      "--headless",
      "--overwrite",
      "--quiet",
      "--window-size",
      `${options.cols ?? 80}x${options.rows ?? 24}`,
      ...(options.title ? ["--title", options.title] : []),
      "-c",
      options.command,
      castPath,
    ],
    { cwd: options.cwd ?? outputDir, env, timeoutMs },
  );
  if (asciinemaRun.exitCode !== 0 || !existsSync(castPath)) {
    throw new ConductorError("internal", `asciinema failed: ${asciinemaRun.stderr.slice(0, 600)}`);
  }
  const commandDurationMs = Math.round(performance.now() - commandStarted);

  const session = replayCast(castPath);
  if (session.outputEvents === 0) {
    throw new ConductorError("internal", `the cast has no terminal output: ${options.command}`);
  }

  const aggRun = await spawnText([aggPath, "--idle-time-limit", "1", "--last-frame-duration", "1", castPath, gifPath], {
    timeoutMs,
  });
  if (aggRun.exitCode !== 0 || !existsSync(gifPath)) {
    throw new ConductorError("internal", `agg failed: ${aggRun.stderr.slice(0, 600)}`);
  }

  const ffmpegRun = await spawnText(
    [
      ffmpegPath,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      gifPath,
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-an",
      videoPath,
    ],
    { timeoutMs },
  );
  if (ffmpegRun.exitCode !== 0 || !existsSync(videoPath)) {
    throw new ConductorError("internal", `ffmpeg failed: ${ffmpegRun.stderr.slice(0, 600)}`);
  }

  const durationMs = await probeDurationMs(videoPath);
  assertVideoDurationMs(durationMs);
  const videoBytes = (await Bun.file(videoPath).arrayBuffer()).byteLength;

  return {
    castPath,
    castSha256: await digest(castPath),
    gifPath,
    gifSha256: await digest(gifPath),
    videoPath,
    videoSha256: await digest(videoPath),
    videoBytes,
    commandDurationMs,
    durationMs,
    events: session.events,
    outputEvents: session.outputEvents,
    exitCode: session.exitCode,
    command: options.command,
    versions: {
      asciinema: await versionOf(asciinemaPath, ["--version"]),
      agg: await versionOf(aggPath, ["--version"]),
      ffmpeg: await versionOf(ffmpegPath, ["-version"]),
    },
  };
}

/** Reads a cast's header as JSON, for callers that need the metadata. */
export function castHeader(path: string): Record<string, unknown> {
  const first = readFileSync(path, "utf8").split("\n")[0] ?? "";
  const header: unknown = parseJson<unknown>(first, null);
  const headerRecord = asRecord(header);
  if (!headerRecord) throw new ConductorError("internal", `cast header is not an object: ${path}`);
  return headerRecord;
}
