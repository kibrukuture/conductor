import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserDoctorResult, runBrowserDoctor } from "#src/capabilities/visual/index.ts";

let doctor: BrowserDoctorResult;

beforeAll(async () => {
  doctor = await runBrowserDoctor({ outputDir: mkdtempSync(join(tmpdir(), "browser-doctor-")) });
}, 60_000);

describe("browser doctor", () => {
  test("launches a real browser and records its exact command and version", () => {
    expect(doctor.launch.executable.length).toBeGreaterThan(0);
    expect(existsSync(doctor.launch.executable)).toBe(true);
    expect(doctor.launch.kind === "playwright" || doctor.launch.kind === "system").toBe(true);
    expect(doctor.launch.version).toMatch(/chrome|chromium/i);
    expect(doctor.launch.command[0]).toBe(doctor.launch.executable);
    expect(doctor.launch.command).toContain("--headless=new");
    expect(doctor.launch.command.some((arg) => arg.startsWith("--screenshot="))).toBe(true);
  });

  test("renders a page and captures a non-blank screenshot", () => {
    expect(existsSync(doctor.screenshot.path)).toBe(true);
    expect(doctor.screenshot.bytes).toBeGreaterThan(5_000);
    expect(doctor.screenshot.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(doctor.screenshot.stats.uniqueColors).toBeGreaterThan(8);
    expect(doctor.screenshot.stats.dominantShare).toBeLessThan(0.99);
    expect(doctor.dom).toContain("Conductor browser doctor");
  });

  test("encodes a short video from the captured frames", () => {
    expect(existsSync(doctor.video.path)).toBe(true);
    expect(doctor.video.bytes).toBeGreaterThan(1_000);
    expect(doctor.video.frames).toBe(2);
    expect(doctor.video.width).toBe(640);
    expect(doctor.video.height).toBe(480);
    expect(doctor.video.durationMs).toBeGreaterThanOrEqual(800);
    expect(doctor.video.durationMs).toBeLessThanOrEqual(1_400);
  });
});
