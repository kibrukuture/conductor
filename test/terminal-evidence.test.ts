import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertVideoDurationMs,
  castHeader,
  recordTerminal,
  replayCast,
  type TerminalCapture,
} from "#src/capabilities/visual/index.ts";

const MARKER = "conductor terminal evidence";
let capture: TerminalCapture;

async function sha256(path: string): Promise<string> {
  return new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
}

beforeAll(async () => {
  capture = await recordTerminal({
    command: `printf '${MARKER}\\n'; sleep 1; printf 'done\\n'`,
    outputDir: mkdtempSync(join(tmpdir(), "terminal-evidence-")),
    title: "terminal evidence",
    env: { CONDUCTOR_TERMINAL_TEST: "1" },
  });
}, 120_000);

describe("terminal recording", () => {
  test("records a v3 cast with real output", () => {
    expect(existsSync(capture.castPath)).toBe(true);
    const session = replayCast(capture.castPath);
    expect(session.version).toBe(3);
    expect(session.events).toBeGreaterThan(0);
    expect(session.outputEvents).toBeGreaterThanOrEqual(2);
    expect(session.output).toContain(MARKER);
    expect(session.output).toContain("done");
    expect(session.exitCode).toBe(0);
  });

  test("the header carries the terminal size and the recorded command", () => {
    const header = castHeader(capture.castPath);
    expect(header["version"]).toBe(3);
    const term = header["term"];
    expect(term).toMatchObject({ cols: 80, rows: 24 });
    expect(header["command"]).toContain(MARKER);
  });

  test("renders the cast to a gif and encodes it to MP4", () => {
    expect(existsSync(capture.gifPath)).toBe(true);
    expect(existsSync(capture.videoPath)).toBe(true);
    expect(capture.videoBytes).toBeGreaterThan(1_000);
    expect(capture.durationMs).toBeGreaterThanOrEqual(1_000);
    expect(capture.durationMs).toBeLessThanOrEqual(45 * 60_000);
  });

  test("the recorded hashes match the files on disk", async () => {
    expect(await sha256(capture.castPath)).toBe(capture.castSha256);
    expect(await sha256(capture.gifPath)).toBe(capture.gifSha256);
    expect(await sha256(capture.videoPath)).toBe(capture.videoSha256);
  });

  test("the tool versions are recorded", () => {
    expect(capture.versions.asciinema).toMatch(/asciinema 3\./);
    expect(capture.versions.agg.length).toBeGreaterThan(0);
    expect(capture.versions.ffmpeg.length).toBeGreaterThan(0);
  });
});

describe("capture failures", () => {
  test("a cast with no terminal output is an error, not an empty clip", () => {
    expect(recordTerminal({ command: ":", outputDir: mkdtempSync(join(tmpdir(), "terminal-empty-")) })).rejects.toThrow(
      /no terminal output/,
    );
  }, 60_000);

  test("a failing command still records, with its exit status", async () => {
    const failed = await recordTerminal({
      command: "printf 'boom\\n'; exit 3",
      outputDir: mkdtempSync(join(tmpdir(), "terminal-fail-")),
    });
    expect(failed.exitCode).toBe(3);
    expect(replayCast(failed.castPath).output).toContain("boom");
  }, 60_000);

  test("duration outside the evidence window is rejected", () => {
    expect(() => assertVideoDurationMs(0)).toThrow(/between/);
    expect(() => assertVideoDurationMs(999)).toThrow(/between/);
    expect(() => assertVideoDurationMs(45 * 60_000 + 1)).toThrow(/between/);
    expect(() => assertVideoDurationMs(1_000)).not.toThrow();
    expect(() => assertVideoDurationMs(45 * 60_000)).not.toThrow();
  });
});
