import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BrowserCandidate,
  type BrowserDoctorResult,
  browserCandidates,
  chooseBrowser,
  runBrowserDoctor,
} from "#src/capabilities/visual/index.ts";
import { ConductorError } from "#src/shared/core.ts";
import { browserProofSkipReason } from "#test/browser-proof-gate.ts";

let doctor: BrowserDoctorResult;
const skipReason = browserProofSkipReason();
const doctorTest = skipReason ? test.skip : test;

beforeAll(async () => {
  if (skipReason) return;
  doctor = await runBrowserDoctor({ outputDir: mkdtempSync(join(tmpdir(), "browser-doctor-")) });
}, 60_000);

describe("browser doctor", () => {
  doctorTest("launches a real browser and records its exact command and version", () => {
    expect(doctor.launch.executable.length).toBeGreaterThan(0);
    expect(existsSync(doctor.launch.executable)).toBe(true);
    expect(doctor.launch.kind === "playwright" || doctor.launch.kind === "system").toBe(true);
    expect(doctor.launch.version).toMatch(/chrome|chromium/i);
    expect(doctor.launch.command[0]).toBe(doctor.launch.executable);
    expect(doctor.launch.command).toContain("--headless=new");
    expect(doctor.launch.command.some((arg) => arg.startsWith("--screenshot="))).toBe(true);
  });

  doctorTest("renders a page and captures a non-blank screenshot", () => {
    expect(existsSync(doctor.screenshot.path)).toBe(true);
    expect(doctor.screenshot.bytes).toBeGreaterThan(5_000);
    expect(doctor.screenshot.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(doctor.screenshot.stats.uniqueColors).toBeGreaterThan(8);
    expect(doctor.screenshot.stats.dominantShare).toBeLessThan(0.99);
    expect(doctor.dom).toContain("Conductor browser doctor");
  });

  doctorTest("encodes a short video from the captured frames", () => {
    expect(existsSync(doctor.video.path)).toBe(true);
    expect(doctor.video.bytes).toBeGreaterThan(1_000);
    expect(doctor.video.frames).toBe(2);
    expect(doctor.video.width).toBe(640);
    expect(doctor.video.height).toBe(480);
    expect(doctor.video.durationMs).toBeGreaterThanOrEqual(800);
    expect(doctor.video.durationMs).toBeLessThanOrEqual(1_400);
  });
});

describe("browser resolution", () => {
  test("Playwright is the first candidate and a missing download falls back", () => {
    const candidates = browserCandidates();
    expect(candidates[0]?.kind).toBe("playwright");
    const fallback = chooseBrowser([
      { kind: "playwright", executable: "/nonexistent/playwright-chromium", origin: "playwright chromium" },
      { kind: "system", executable: "/bin/echo", origin: "system browser (test)" },
    ]);
    expect(fallback.kind).toBe("system");
    expect(fallback.executable).toBe("/bin/echo");
  });

  test("when nothing exists the error names every path that was tried", () => {
    const candidates: BrowserCandidate[] = [
      { kind: "playwright", executable: "/nonexistent/a", origin: "playwright chromium" },
      { kind: "system", executable: "/nonexistent/b", origin: "system browser (test)" },
    ];
    let error: unknown = null;
    try {
      chooseBrowser(candidates);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConductorError);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("/nonexistent/a");
    expect(message).toContain("/nonexistent/b");
  });
});
