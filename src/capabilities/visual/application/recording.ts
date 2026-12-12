import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { asRecord, ConductorError } from "#src/shared/core.ts";

/**
 * A finished computer-use or browser session leaves four things behind, and
 * the bundle is how the engine checks them before a step can be done: a real
 * video, a hashed action log, at least one screenshot, and a deterministic
 * result. A missing or tampered piece is a capture error, not a note.
 */

export interface RecordingVideo {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly durationMs: number;
}

export interface RecordingActions {
  readonly path: string;
  readonly sha256: string;
  readonly count: number;
}

export interface RecordingFrame {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface RecordingResult {
  readonly hasPassed: boolean;
  /** The command that produced the deterministic result. */
  readonly command: string;
}

export interface RecordingManifest {
  readonly video: RecordingVideo;
  readonly actions: RecordingActions;
  readonly screenshots: readonly RecordingFrame[];
  readonly deterministic: RecordingResult;
}

export interface RecordingInput {
  /** The bundle directory. Media should live in it. */
  readonly dir: string;
  readonly video: { readonly path: string; readonly durationMs: number };
  readonly actions: string;
  readonly screenshots: readonly string[];
  readonly deterministic: RecordingResult;
}

const VIDEO_SUFFIXES = new Set([".mp4", ".webm", ".mov"]);

function hashOf(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function countActions(path: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConductorError("invalid_input", `action log is not JSON: ${String(error)}`);
  }
  if (Array.isArray(parsed)) return parsed.length;
  const parsedRecord = asRecord(parsed);
  if (parsedRecord && Array.isArray(parsedRecord["actions"])) return parsedRecord["actions"].length;
  throw new ConductorError("invalid_input", "action log has no actions array");
}

function relativeTo(dir: string, path: string): string {
  const absolute = resolve(path);
  const bundleDir = resolve(dir);
  return absolute.startsWith(`${bundleDir}/`) ? absolute.slice(bundleDir.length + 1) : basename(absolute);
}

/** Writes recording.json and returns the hashes the engine will re-check. */
export function writeRecordingBundle(input: RecordingInput): RecordingManifest {
  const dir = resolve(input.dir);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(input.video.path)) throw new ConductorError("invalid_input", `video is missing: ${input.video.path}`);
  if (input.video.durationMs <= 0) throw new ConductorError("invalid_input", "video has no duration");
  if (!existsSync(input.actions)) throw new ConductorError("invalid_input", `action log is missing: ${input.actions}`);
  if (input.screenshots.length === 0) throw new ConductorError("invalid_input", "a recording needs a screenshot");
  for (const frame of input.screenshots) {
    if (!existsSync(frame)) throw new ConductorError("invalid_input", `screenshot is missing: ${frame}`);
  }

  const manifest: RecordingManifest = {
    video: {
      path: relativeTo(dir, input.video.path),
      sha256: hashOf(input.video.path),
      bytes: sizeOf(input.video.path),
      durationMs: input.video.durationMs,
    },
    actions: {
      path: relativeTo(dir, input.actions),
      sha256: hashOf(input.actions),
      count: countActions(input.actions),
    },
    screenshots: input.screenshots.map((frame) => ({
      path: relativeTo(dir, frame),
      sha256: hashOf(frame),
      bytes: sizeOf(frame),
    })),
    deterministic: input.deterministic,
  };
  writeFileSync(join(dir, "recording.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

interface EntryCheck {
  /** The file and its record, when there is one to look at further. */
  readonly found: { readonly path: string; readonly record: Record<string, unknown> } | null;
  readonly errors: readonly string[];
}

function checkEntry(entry: unknown, root: string, label: string, isBytesRequired: boolean): EntryCheck {
  const entryRecord = asRecord(entry);
  if (!entryRecord) {
    return { found: null, errors: [`${label} entry is missing`] };
  }
  if (typeof entryRecord["path"] !== "string" || entryRecord["path"].trim().length === 0) {
    return { found: null, errors: [`${label} has no path`] };
  }
  const path = resolve(root, entryRecord["path"]);
  if (!existsSync(path)) {
    return { found: null, errors: [`${label} file is missing: ${entryRecord["path"]}`] };
  }
  const errors: string[] = [];
  if (isBytesRequired && (typeof entryRecord["bytes"] !== "number" || entryRecord["bytes"] < 1 || sizeOf(path) < 1)) {
    errors.push(`${label} file is empty: ${entryRecord["path"]}`);
  }
  if (typeof entryRecord["sha256"] !== "string" || entryRecord["sha256"] !== hashOf(path)) {
    errors.push(`${label} hash does not match the file: ${entryRecord["path"]}`);
  }
  return { found: { path, record: entryRecord }, errors };
}

/** Every reason the bundle is not a finished recording. Empty means valid. */
export function auditRecordingBundle(bundlePath: string): string[] {
  if (!existsSync(bundlePath)) return [`recording bundle is missing: ${bundlePath}`];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(bundlePath, "utf8"));
  } catch (error) {
    return [`recording bundle is not JSON: ${String(error)}`];
  }
  const parsedRecord = asRecord(parsed);
  if (!parsedRecord) return ["recording bundle is not an object"];
  const errors: string[] = [];
  const root = dirname(resolve(bundlePath));

  const { found: video, errors: videoErrors } = checkEntry(parsedRecord["video"], root, "video", true);
  errors.push(...videoErrors);
  if (video) {
    if (!VIDEO_SUFFIXES.has(extname(video.path).toLowerCase())) {
      errors.push(`video is not a recording format: ${String(video.record["path"])}`);
    }
    if (typeof video.record["durationMs"] !== "number" || video.record["durationMs"] <= 0) {
      errors.push("video has no duration");
    }
  }

  const { found: actions, errors: actionErrors } = checkEntry(parsedRecord["actions"], root, "action log", false);
  errors.push(...actionErrors);
  if (actions) {
    if (typeof actions.record["count"] !== "number" || actions.record["count"] < 1) errors.push("action log is empty");
    try {
      if (countActions(actions.path) !== actions.record["count"]) {
        errors.push("action log count does not match its file");
      }
    } catch {
      errors.push("action log is not a readable action list");
    }
  }

  if (!Array.isArray(parsedRecord["screenshots"]) || parsedRecord["screenshots"].length === 0) {
    errors.push("screenshots are missing");
  } else {
    for (const [index, frame] of parsedRecord["screenshots"].entries())
      errors.push(...checkEntry(frame, root, `screenshot ${index}`, true).errors);
  }

  const checkRecord = asRecord(parsedRecord["deterministic"]);
  if (!checkRecord) {
    errors.push("deterministic result is missing");
  } else {
    if (checkRecord["hasPassed"] !== true) errors.push("deterministic result did not pass");
    if (typeof checkRecord["command"] !== "string" || checkRecord["command"].trim().length === 0) {
      errors.push("deterministic result has no command");
    }
  }
  return errors;
}
