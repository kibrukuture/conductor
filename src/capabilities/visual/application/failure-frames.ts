import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type CaptureOptions,
  type CaptureResult,
  captureScreenshot,
} from "#src/capabilities/visual/application/capture.ts";

/** One renderable state of the surface under test. */
export interface FrameSource {
  readonly html?: string;
  readonly url?: string;
}

export interface FailureFrameOptions {
  readonly outputDir: string;
  /** Used in both file names and as the frame identity. */
  readonly name: string;
  readonly viewport?: CaptureOptions["viewport"];
  readonly fixedNow?: string;
  readonly includeDom?: boolean;
  /** Renders the surface as it is now; called before the step and after a failure. */
  readonly render: () => Promise<FrameSource> | FrameSource;
  /** The step under test. */
  readonly run: () => Promise<void>;
}

export interface FailureFrameResult {
  readonly hasPassed: boolean;
  readonly before: CaptureResult;
  readonly after?: CaptureResult;
  readonly error?: string;
}

function fileStem(name: string): string {
  const stem = name
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!stem) throw new Error("failure frames need a non-empty name");
  return stem;
}

/**
 * Captures the state before a step and, only when the step fails, the state
 * after it. A passing step leaves one frame; a failure leaves the pair that
 * shows the change.
 */
export async function runWithFailureFrames(options: FailureFrameOptions): Promise<FailureFrameResult> {
  const stem = fileStem(options.name);
  mkdirSync(options.outputDir, { recursive: true });
  const capture = async (suffix: "before" | "after"): Promise<CaptureResult> => {
    const source = await options.render();
    if (!source.html && !source.url) {
      throw new Error(`frame ${stem}-${suffix} has no html or url`);
    }
    return captureScreenshot({
      ...source,
      outputPath: join(options.outputDir, `${stem}-${suffix}.png`),
      ...(options.viewport ? { viewport: options.viewport } : {}),
      ...(options.fixedNow ? { fixedNow: options.fixedNow } : {}),
      ...(options.includeDom ? { includeDom: true } : {}),
    });
  };

  const before = await capture("before");
  try {
    await options.run();
    return { hasPassed: true, before };
  } catch (error) {
    const after = await capture("after");
    return {
      hasPassed: false,
      before,
      after,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
