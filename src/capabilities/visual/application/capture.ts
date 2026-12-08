import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chromium } from "playwright";
import { ConductorError } from "#src/shared/core.ts";

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export interface CaptureOptions {
  /** Inline document to render. Exactly one of html or url is required. */
  html?: string;
  /** Browser binary to drive. Defaults to Playwright's Chromium. */
  executable?: string;
  /** Page to render. Exactly one of html or url is required. */
  url?: string;
  outputPath: string;
  viewport?: Viewport;
  /** Frozen clock in ISO form. Default 2026-01-01T00:00:00.000Z. */
  fixedNow?: string;
  /** Also return the rendered DOM, read from a second headless pass. */
  includeDom?: boolean;
}

export interface CaptureResult {
  readonly path: string;
  /** The exact argv used for the screenshot pass. */
  readonly command: readonly string[];
  readonly bytes: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly dom?: string;
}

const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 720 };
const DEFAULT_NOW = "2026-01-01T00:00:00.000Z";

/** Freezes the page clock and seeds randomness before any page script runs. */
function freezeScript(fixed: number): string {
  return `<script>(() => {
  const RealDate = Date;
  function FrozenDate(...args) {
    return args.length === 0 ? new RealDate(${fixed}) : new RealDate(...args);
  }
  FrozenDate.now = () => ${fixed};
  FrozenDate.parse = RealDate.parse;
  FrozenDate.UTC = RealDate.UTC;
  FrozenDate.prototype = RealDate.prototype;
  globalThis.Date = FrozenDate;
  let seed = 1;
  Math.random = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
})();</script>`;
}

function withFrozenClock(html: string, fixed: number): string {
  const script = freezeScript(fixed);
  const head = /<head[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return `${html.slice(0, at)}${script}${html.slice(at)}`;
  }
  const htmlTag = /<html[^>]*>/i.exec(html);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return `${html.slice(0, at)}<head>${script}</head>${html.slice(at)}`;
  }
  return `${script}${html}`;
}

function launchArgs(input: {
  viewport: Viewport;
  profile: string;
  source: string;
  screenshot?: string;
  dumpDom?: boolean;
}): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--force-color-profile=srgb",
    "--force-device-scale-factor=1",
    `--window-size=${input.viewport.width},${input.viewport.height}`,
    "--virtual-time-budget=1000",
    "--run-all-compositor-stages-before-draw",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    // GitHub's Ubuntu runners block the user namespace Chromium's sandbox
    // needs, so CI runs without it. Local runs keep the sandbox.
    ...(process.env["CI"] ? ["--no-sandbox"] : []),
    `--user-data-dir=${input.profile}`,
    ...(input.screenshot ? [`--screenshot=${input.screenshot}`] : []),
    ...(input.dumpDom ? ["--dump-dom"] : []),
    input.source,
  ];
}

async function runChrome(args: string[], executable: string): Promise<string> {
  const child = Bun.spawn([executable, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new ConductorError("internal", `chromium exited ${exitCode}: ${stderr.slice(0, 400)}`);
  }
  return stdout;
}

/**
 * Renders one page in headless Chromium and writes a PNG. Viewport, locale,
 * timezone, clock and randomness are fixed, so the same document produces the
 * same image on the same machine.
 *
 * Chrome is driven directly with its CLI flags. Playwright's process handshake
 * loses its remote-debugging pipes when many test files launch browsers at
 * once under Bun, and a lost pipe cannot be retried.
 */
export async function captureScreenshot(options: CaptureOptions): Promise<CaptureResult> {
  if (!options.html && !options.url) {
    throw new ConductorError("invalid_input", "capture needs html or url");
  }
  if (options.html && options.url) {
    throw new ConductorError("invalid_input", "capture takes html or url, not both");
  }
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const fixed = Date.parse(options.fixedNow ?? DEFAULT_NOW);
  if (Number.isNaN(fixed)) {
    throw new ConductorError("invalid_input", `invalid fixedNow: ${options.fixedNow}`);
  }
  mkdirSync(dirname(options.outputPath), { recursive: true });
  const profile = mkdtempSync(join(tmpdir(), "conductor-chrome-"));
  const browserPath = options.executable ?? chromium.executablePath();
  try {
    let source = options.url ?? "";
    if (options.html) {
      const file = `${options.outputPath}.html`;
      writeFileSync(file, withFrozenClock(options.html, fixed));
      source = `file://${file}`;
    }
    const argv = launchArgs({ viewport, profile, source, screenshot: options.outputPath });
    await runChrome(argv, browserPath);
    const buffer = readFileSync(options.outputPath);
    const capture: CaptureResult = {
      path: options.outputPath,
      command: [browserPath, ...argv],
      bytes: buffer.byteLength,
      sha256: new Bun.CryptoHasher("sha256").update(buffer).digest("hex"),
      width: viewport.width,
      height: viewport.height,
    };
    if (options.includeDom) {
      const dom = await runChrome(launchArgs({ viewport, profile, source, dumpDom: true }), browserPath);
      return { ...capture, dom };
    }
    return capture;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}
