import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { assertNonBlank, assertRegions, type ImageStats } from "#src/capabilities/visual/application/assert.ts";
import { captureScreenshot, type Viewport } from "#src/capabilities/visual/application/capture.ts";
import { recordCompletionVideo, type VideoResult } from "#src/capabilities/visual/application/video.ts";
import { ConductorError } from "#src/shared/core.ts";

/**
 * Proves this machine can render and record. It drives a browser binary with
 * its own CLI flags; it never opens an agentic browser session.
 */

export interface BrowserCandidate {
  readonly kind: "playwright" | "system";
  readonly executable: string;
  /** Where the candidate came from, for the failure report. */
  readonly origin: string;
}

export interface BrowserLaunch {
  readonly kind: BrowserCandidate["kind"];
  readonly executable: string;
  readonly origin: string;
  readonly version: string;
  /** The exact argv of the screenshot pass. */
  readonly command: readonly string[];
}

export interface BrowserDoctorResult {
  readonly launch: BrowserLaunch;
  readonly screenshot: {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
    readonly stats: ImageStats;
  };
  readonly video: VideoResult;
  readonly dom: string;
  readonly outputDir: string;
}

const SYSTEM_PATHS: Readonly<Record<string, readonly string[]>> = {
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ],
  linux: ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"],
  win32: [
    join(process.env["PROGRAMFILES"] ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    join(
      process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)",
      "Google",
      "Chrome",
      "Application",
      "chrome.exe",
    ),
  ],
};

/** Playwright first, then the system browser for this platform. */
export function browserCandidates(targetPlatform: string = process.platform): BrowserCandidate[] {
  const candidates: BrowserCandidate[] = [
    { kind: "playwright", executable: chromium.executablePath(), origin: "playwright chromium" },
  ];
  for (const path of SYSTEM_PATHS[targetPlatform] ?? []) {
    candidates.push({ kind: "system", executable: path, origin: `system browser (${targetPlatform})` });
  }
  for (const name of ["google-chrome", "chromium"]) {
    const onPath = Bun.which(name);
    if (onPath) candidates.push({ kind: "system", executable: onPath, origin: `PATH: ${name}` });
  }
  return candidates;
}

/** The first candidate that exists on disk; otherwise every path that was tried. */
export function chooseBrowser(candidates: readonly BrowserCandidate[]): BrowserCandidate {
  const match = candidates.find((candidate) => existsSync(candidate.executable));
  if (match) return match;
  const attempts = candidates.map((candidate) => `${candidate.origin}: ${candidate.executable}`).join("; ");
  throw new ConductorError("internal", `no browser to launch; tried ${attempts}`);
}

async function versionOf(executable: string): Promise<string> {
  try {
    const child = Bun.spawn([executable, "--version"], { stdout: "pipe", stderr: "pipe" });
    const output = await new Response(child.stdout).text();
    if ((await child.exited) !== 0) return "unknown";
    return output.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

const VIEWPORT: Viewport = { width: 640, height: 480 };

function doctorHtml(background: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; padding: 0; background: ${background}; }
  #banner { position: absolute; left: 0; top: 0; width: 200px; height: 120px; background: #d32f2f; }
  h1 { position: absolute; left: 20px; top: 150px; font: 700 30px sans-serif; color: #111111; }
</style></head>
<body><div id="banner"></div><h1>Conductor browser doctor</h1></body></html>`;
}

/**
 * Launches the chosen browser, renders a known document, asserts the image by
 * color and content, then encodes a two-frame clip. Any failure names the
 * exact executable, version and command that was tried.
 */
export async function runBrowserDoctor(options: {
  outputDir: string;
  candidates?: readonly BrowserCandidate[];
}): Promise<BrowserDoctorResult> {
  const candidate = chooseBrowser(options.candidates ?? browserCandidates());
  const version = await versionOf(candidate.executable);
  const outputDir = resolve(options.outputDir);
  const screenshotPath = join(outputDir, "doctor.png");
  const secondPath = join(outputDir, "doctor-2.png");
  const videoPath = join(outputDir, "doctor.mp4");

  let capture: Awaited<ReturnType<typeof captureScreenshot>>;
  try {
    capture = await captureScreenshot({
      html: doctorHtml("#ffffff"),
      outputPath: screenshotPath,
      viewport: VIEWPORT,
      executable: candidate.executable,
      includeDom: true,
    });
  } catch (error) {
    throw new ConductorError(
      "internal",
      `browser doctor failed to launch ${candidate.origin} ${version}: ${String(error)}`,
      { executable: candidate.executable, version, command: [candidate.executable, "--headless=new"] },
    );
  }

  const stats = await assertNonBlank(capture.path);
  await assertRegions(capture.path, [
    { name: "banner", x: 20, y: 20, width: 160, height: 80, color: "#d32f2f", tolerance: 8, minShare: 0.98 },
  ]);
  const dom = capture.dom ?? "";
  if (!dom.includes("Conductor browser doctor")) {
    throw new ConductorError("internal", "the page rendered without its heading", { command: capture.command });
  }

  await captureScreenshot({
    html: doctorHtml("#f5f5f5"),
    outputPath: secondPath,
    viewport: VIEWPORT,
    executable: candidate.executable,
  });
  const video = await recordCompletionVideo({
    frames: [capture.path, secondPath],
    outputPath: videoPath,
    fps: 2,
    minSeconds: 1,
    maxSeconds: 1,
  });

  return {
    launch: {
      kind: candidate.kind,
      executable: candidate.executable,
      origin: candidate.origin,
      version,
      command: capture.command,
    },
    screenshot: { path: capture.path, bytes: capture.bytes, sha256: capture.sha256, stats },
    video,
    dom,
    outputDir,
  };
}
