import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { chromium, type Page } from "playwright";
import { ConductorError } from "../../../shared/core";

export interface Viewport {
  readonly width: number;
  readonly height: number;
}

export interface CaptureOptions {
  /** Inline document to render. Exactly one of html or url is required. */
  html?: string;
  /** Page to render. Exactly one of html or url is required. */
  url?: string;
  outputPath: string;
  viewport?: Viewport;
  /** Frozen clock in ISO form. Default 2026-01-01T00:00:00.000Z. */
  fixedNow?: string;
  /** Runs after the page is laid out and before the screenshot. */
  onPageReady?: (page: Page) => Promise<void>;
}

export interface CaptureResult {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
}

const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 720 };
const DEFAULT_NOW = "2026-01-01T00:00:00.000Z";

const FREEZE_SCRIPT = (fixed: number): string => `(() => {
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
})();`;

/**
 * Renders one page in headless Chromium and writes a PNG. Viewport, locale,
 * timezone, clock and randomness are fixed, so the same document produces the
 * same image on the same machine.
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

  const browser = await chromium.launch({
    headless: true,
    args: ["--force-color-profile=srgb", "--hide-scrollbars", "--font-render-hinting=none"],
  });
  try {
    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    await context.addInitScript(FREEZE_SCRIPT(fixed));
    const page = await context.newPage();
    if (options.html) {
      await page.setContent(options.html, { waitUntil: "load" });
    } else if (options.url) {
      await page.goto(options.url, { waitUntil: "load" });
    }
    // Animations never settle; a screenshot of a moving page is not evidence.
    await page.addStyleTag({
      content:
        "*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}",
    });
    // The callbacks run in the page, whose DOM lib is not part of this project.
    await page.evaluate("document.fonts ? document.fonts.ready : Promise.resolve()");
    await page.evaluate(
      "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    await options.onPageReady?.(page);
    await page.screenshot({ path: options.outputPath, animations: "disabled", caret: "hide" });
    const buffer = readFileSync(options.outputPath);
    return {
      path: options.outputPath,
      bytes: buffer.byteLength,
      sha256: new Bun.CryptoHasher("sha256").update(buffer).digest("hex"),
      width: viewport.width,
      height: viewport.height,
    };
  } finally {
    await browser.close();
  }
}
