import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import sharp from "sharp";
import { assertNonBlank } from "#src/capabilities/visual/application/assert.ts";
import {
  type CaptureOptions,
  type CaptureResult,
  captureScreenshot,
} from "#src/capabilities/visual/application/capture.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface VideoOptions {
  /** Ordered PNG frames. The sequence is the slide deck of the completed plan. */
  readonly frames: readonly string[];
  readonly outputPath: string;
  /** Frames per second. Default 2. */
  readonly fps?: number;
  /** Shortest accepted video in seconds. Default 15. */
  readonly minSeconds?: number;
  /** Longest accepted video in seconds. Default 45. */
  readonly maxSeconds?: number;
}

export interface VideoResult {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly durationMs: number;
  readonly frames: number;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
}

function executable(name: string): string {
  const path = Bun.which(name);
  if (!path) throw new ConductorError("internal", `${name} is not installed or not on PATH`);
  return path;
}

async function run(command: string, args: string[]): Promise<string> {
  const child = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new ConductorError("internal", `${command} exited ${exitCode}: ${stderr.slice(0, 600)}`);
  }
  return stdout;
}

async function probeDurationMs(path: string): Promise<number> {
  const output = await run(executable("ffprobe"), [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=nw=1:nk=1",
    path,
  ]);
  const seconds = Number.parseFloat(output.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new ConductorError("internal", `ffprobe returned no duration for ${path}`);
  }
  return Math.round(seconds * 1000);
}

/**
 * Encodes the completion slide deck into an H.264 MP4 at a constant frame rate.
 * The duration is frames / fps and must stay inside the evidence window; a
 * video outside it is a plan mistake, not a shorter clip.
 */
export async function recordCompletionVideo(options: VideoOptions): Promise<VideoResult> {
  const fps = options.fps ?? 2;
  const minSeconds = options.minSeconds ?? 15;
  const maxSeconds = options.maxSeconds ?? 45;
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new ConductorError("invalid_input", `fps must be positive, got ${fps}`);
  }
  if (options.frames.length < 2) {
    throw new ConductorError("invalid_input", "a completion video needs at least two frames");
  }
  for (const frame of options.frames) {
    if (!existsSync(frame)) throw new ConductorError("not_found", `missing frame: ${frame}`);
  }
  const seconds = options.frames.length / fps;
  if (seconds < minSeconds || seconds > maxSeconds) {
    throw new ConductorError(
      "invalid_input",
      `video would be ${seconds.toFixed(1)}s; keep it between ${minSeconds}s and ${maxSeconds}s`,
    );
  }

  const sizes = await Promise.all(
    options.frames.map(async (frame) => {
      const metadata = await sharp(frame).metadata();
      if (!metadata.width || !metadata.height) {
        throw new ConductorError("invalid_input", `frame has no size: ${frame}`);
      }
      return { width: metadata.width, height: metadata.height };
    }),
  );
  const firstSize = sizes[0];
  if (!firstSize) throw new ConductorError("invalid_input", "no frames to encode");
  const width = firstSize.width;
  const height = firstSize.height;
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new ConductorError("invalid_input", `frames must have even dimensions, got ${width}x${height}`);
  }
  if (sizes.some((size) => size.width !== width || size.height !== height)) {
    throw new ConductorError("invalid_input", "every frame must have the same size");
  }

  mkdirSync(dirname(options.outputPath), { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "conductor-video-"));
  try {
    options.frames.forEach((frame, index) => {
      copyFileSync(frame, join(work, `frame-${String(index + 1).padStart(4, "0")}.png`));
    });
    await run(executable("ffmpeg"), [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-framerate",
      String(fps),
      "-i",
      join(work, "frame-%04d.png"),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(fps),
      "-movflags",
      "+faststart",
      options.outputPath,
    ]);
    const buffer = readFileSync(options.outputPath);
    const durationMs = await probeDurationMs(options.outputPath);
    return {
      path: options.outputPath,
      bytes: buffer.byteLength,
      sha256: new Bun.CryptoHasher("sha256").update(buffer).digest("hex"),
      durationMs,
      frames: options.frames.length,
      fps,
      width,
      height,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export interface ProjectStartOptions {
  readonly directory: string;
  readonly html?: string;
  readonly url?: string;
  readonly viewport?: CaptureOptions["viewport"];
  readonly fixedNow?: string;
  readonly includeDom?: boolean;
}

/**
 * The state before any step runs. It lives beside the completion video so the
 * pair shows where the plan started and where it ended.
 */
export async function captureProjectStart(options: ProjectStartOptions): Promise<CaptureResult> {
  const source = options.html ? { html: options.html } : options.url ? { url: options.url } : null;
  if (!source) throw new ConductorError("invalid_input", "project start needs html or url");
  mkdirSync(options.directory, { recursive: true });
  const snapshot = await captureScreenshot({
    ...source,
    outputPath: join(options.directory, "project-start.png"),
    ...(options.viewport ? { viewport: options.viewport } : {}),
    ...(options.fixedNow ? { fixedNow: options.fixedNow } : {}),
    ...(options.includeDom ? { includeDom: true } : {}),
  });
  await assertNonBlank(snapshot.path);
  return snapshot;
}
