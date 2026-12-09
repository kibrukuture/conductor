import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import type { ActionRecord, DeterministicRun, DogfoodAction } from "#src/capabilities/browser/domain/dogfood.ts";
import { assertNonBlank, recordCompletionVideo, writeRecordingBundle } from "#src/capabilities/visual/index.ts";
import { assertNever, ConductorError } from "#src/shared/core.ts";

/**
 * Deterministic browser dogfood. No model, no discovery: the caller writes the
 * exact actions, and the run either performs all of them or names the first
 * one that failed. The action log and a final frame are written next to the
 * profile, so a failure can be read after the browser is gone.
 */

export interface DeterministicOptions {
  readonly url: string;
  readonly actions: readonly DogfoodAction[];
  /** The session directory; the recording bundle is written here. */
  readonly outputDir: string;
  /** Named as the deterministic command in the recording bundle. */
  readonly command?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly timeoutMs?: number;
  /** The browser implementation; tests pass a fake, the proof passes Playwright. */
  readonly browser?: BrowserPort | undefined;
}

/** The page operations the deterministic action list needs, and nothing else. */
export interface BrowserActionPage {
  goto(url: string): Promise<void>;
  click(target: string): Promise<void>;
  fill(target: string, text: string): Promise<void>;
  bodyText(): Promise<string>;
  inputValue(target: string): Promise<string>;
  waitForVisible(target: string): Promise<void>;
  screenshot(path: string): Promise<void>;
}

export interface BrowserSessionPort {
  readonly page: BrowserActionPage;
  close(): Promise<void>;
}

export interface BrowserPort {
  open(options: {
    readonly viewport: { readonly width: number; readonly height: number };
    readonly timeoutMs: number;
  }): Promise<BrowserSessionPort>;
}

const DEFAULT_VIEWPORT = { width: 1280, height: 720 } as const;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function playwrightPage(page: Page): BrowserActionPage {
  return {
    goto: async (url) => {
      await page.goto(url, { waitUntil: "networkidle" });
    },
    click: async (target) => {
      await page.locator(target).click();
    },
    fill: async (target, text) => {
      await page.locator(target).fill(text);
    },
    bodyText: async () => (await page.locator("body").textContent()) ?? "",
    inputValue: (target) => page.locator(target).inputValue(),
    waitForVisible: async (target) => {
      await page.locator(target).first().waitFor({ state: "visible" });
    },
    screenshot: async (path) => {
      await page.screenshot({ path });
    },
  };
}

const playwrightPort: BrowserPort = {
  async open(options) {
    const client = await chromium.launch({ headless: true });
    const context = await client.newContext({
      viewport: options.viewport,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      colorScheme: "light",
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(options.timeoutMs);
    return { page: playwrightPage(page), close: () => client.close() };
  },
};

async function perform(page: BrowserActionPage, action: DogfoodAction): Promise<string> {
  switch (action.kind) {
    case "goto":
      await page.goto(action.url);
      return action.url;
    case "click":
      await page.click(action.target);
      return action.target;
    case "fill":
      await page.fill(action.target, action.text);
      return `${action.target} = ${action.text}`;
    case "expectText": {
      const body = await page.bodyText();
      if (!body.includes(action.text)) {
        throw new Error(`the page never showed ${JSON.stringify(action.text)}`);
      }
      return action.text;
    }
    case "expectValue": {
      const text = await page.inputValue(action.target);
      if (text !== action.text) {
        throw new Error(`${action.target} held ${JSON.stringify(text)}`);
      }
      return `${action.target} = ${action.text}`;
    }
    case "expectVisible":
      await page.waitForVisible(action.target);
      return action.target;
    default:
      return assertNever(action);
  }
}

export async function runDeterministicDogfood(options: DeterministicOptions): Promise<DeterministicRun> {
  if (options.actions.length === 0) throw new ConductorError("invalid_input", "a deterministic run needs actions");
  const dir = resolve(options.outputDir);
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const records: ActionRecord[] = [];
  const captures: string[] = [];
  let failure: string | null = null;

  const port = options.browser ?? playwrightPort;
  const session = await port.open({
    viewport: options.viewport ?? DEFAULT_VIEWPORT,
    timeoutMs: options.timeoutMs ?? 15_000,
  });
  try {
    const page = session.page;
    await page.goto(options.url);

    for (const [index, action] of options.actions.entries()) {
      const at = Date.now() - started;
      try {
        const detail = await perform(page, action);
        records.push({ index, kind: action.kind, detail, ok: true, at });
      } catch (error) {
        const detail = messageOf(error);
        records.push({ index, kind: action.kind, detail, ok: false, at });
        failure = `${action.kind}: ${detail}`;
      }
      const frame = join(dir, `step-${index + 1}.png`);
      await page.screenshot(frame);
      await assertNonBlank(frame);
      captures.push(frame);
      if (failure) break;
    }

    const path = join(dir, failure ? "failure.png" : "final.png");
    await page.screenshot(path);
    await assertNonBlank(path);
    captures.push(path);
  } finally {
    await session.close();
  }

  const durationMs = Date.now() - started;
  const ok = failure === null && records.length === options.actions.length && records.every((record) => record.ok);
  const actionsPath = join(dir, "actions.json");
  writeFileSync(actionsPath, `${JSON.stringify({ ok, failure, actions: records, captures, durationMs }, null, 2)}\n`);
  const video = await recordCompletionVideo({
    frames: captures,
    outputPath: join(dir, "session.mp4"),
    fps: 2,
    minSeconds: 1,
    maxSeconds: Math.max(1, Math.ceil(captures.length / 2)),
  });
  writeRecordingBundle({
    dir,
    video: { path: video.path, durationMs: video.durationMs },
    actions: actionsPath,
    screenshots: captures,
    deterministic: { hasPassed: ok, command: options.command ?? "deterministic browser action sequence" },
  });
  return { ok, actions: records, captures, failure, durationMs };
}
