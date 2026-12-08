import { rejectionOf, messageOf } from "#test/helpers.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { captureProjectStart, recordCompletionVideo, VisualAssertionError } from "#src/capabilities/visual/index.ts";
import { mustExist } from "#src/shared/core.ts";

const WIDTH = 640;
const HEIGHT = 360;

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "conductor-video-"));
}

async function makeFrames(
  dir: string,
  count: number,
  options: { width?: number; height?: number; hue?: number } = {},
): Promise<string[]> {
  mkdirSync(dir, { recursive: true });
  const width = options.width ?? WIDTH;
  const height = options.height ?? HEIGHT;
  const frames: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const step = index + 1;
    const hue = (options.hue ?? 200) + index * 4;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <rect width="100%" height="100%" fill="hsl(${hue},45%,18%)" />
      <rect x="40" y="40" width="${width - 80}" height="${height - 80}" rx="16" fill="hsl(${hue},55%,32%)" />
      <text x="70" y="150" font-family="sans-serif" font-size="44" fill="#f0f6fc">Step ${step}</text>
      <text x="70" y="210" font-family="sans-serif" font-size="24" fill="#c9d1d9">verified work</text>
    </svg>`;
    const path = join(dir, `frame-${String(step).padStart(4, "0")}.png`);
    await sharp(Buffer.from(svg)).png().toFile(path);
    frames.push(path);
  }
  return frames;
}

function mp4Signature(path: string): string {
  return readFileSync(path).subarray(4, 8).toString("ascii");
}

describe("completion video", () => {
  test("30 frames at 2 fps encode a 15 second MP4", async () => {
    const dir = workspace();
    const frames = await makeFrames(dir, 30);
    const output = join(dir, "completion.mp4");
    const result = await recordCompletionVideo({ frames, outputPath: output, fps: 2 });

    expect(existsSync(output)).toBe(true);
    expect(result.bytes).toBeGreaterThan(5_000);
    expect(result.sha256).toHaveLength(64);
    expect(result.frames).toBe(30);
    expect(result.fps).toBe(2);
    expect(result.width).toBe(WIDTH);
    expect(result.height).toBe(HEIGHT);
    expect(result.durationMs).toBeGreaterThanOrEqual(14_900);
    expect(result.durationMs).toBeLessThanOrEqual(15_100);
    expect(mp4Signature(output)).toBe("ftyp");
  }, 30_000);

  test("a video shorter than 15 seconds is refused", async () => {
    const dir = workspace();
    const frames = await makeFrames(dir, 4);
    const failure = await rejectionOf(recordCompletionVideo({ frames, outputPath: join(dir, "short.mp4"), fps: 2 }));
    expect(messageOf(failure)).toMatch(
      "between 15s and 45s",
    );
  });

  test("a video longer than 45 seconds is refused", async () => {
    const dir = workspace();
    const frames = await makeFrames(dir, 10);
    const failure = await rejectionOf(recordCompletionVideo({ frames, outputPath: join(dir, "long.mp4"), fps: 0.2 }));
    expect(messageOf(failure)).toMatch(
      "between 15s and 45s",
    );
  });

  test("frames of different sizes are refused", async () => {
    const dir = workspace();
    const frames = await makeFrames(dir, 30);
    const oddDir = join(dir, "odd");
    const odd = await makeFrames(oddDir, 1, { width: 320, height: 240 });
    frames[29] = mustExist(odd[0], "odd[0]");
    const failure = await rejectionOf(recordCompletionVideo({ frames, outputPath: join(dir, "mixed.mp4") }));
    expect(messageOf(failure)).toMatch("same size");
  });

  test("a missing frame is reported", async () => {
    const dir = workspace();
    const frames = await makeFrames(dir, 30);
    frames[3] = join(dir, "absent.png");
    const failure = await rejectionOf(recordCompletionVideo({ frames, outputPath: join(dir, "missing.mp4") }));
    expect(messageOf(failure)).toMatch(
      "missing frame",
    );
  });

  test("the project start snapshot is a non-blank PNG", async () => {
    const dir = workspace();
    const result = await captureProjectStart({
      directory: join(dir, "evidence"),
      html: `<!doctype html><html><head><style>
        body { margin: 0; background: #0d1117; color: #f0f6fc; font-family: sans-serif; }
        header { padding: 24px; background: #1f6feb; font-size: 28px; }
        main { padding: 24px; display: flex; gap: 16px; }
        .card { background: #161b22; border: 1px solid #30363d; padding: 16px; width: 220px; }
      </style></head><body>
        <header>Project start</header>
        <main>
          <section class="card"><h2>Plan</h2><p>checkout flow</p></section>
          <section class="card"><h2>Steps</h2><p>0 of 6 done</p></section>
          <section class="card"><h2>Branch</h2><p>conductor/checkout</p></section>
        </main>
      </body></html>`,
    });
    expect(result.path).toBe(join(dir, "evidence", "project-start.png"));
    expect(result.bytes).toBeGreaterThan(1_000);
    expect(result.width).toBe(1280);
    expect(result.height).toBe(720);
    const metadata = await sharp(result.path).metadata();
    expect(metadata.width).toBe(1280);
    expect(metadata.height).toBe(720);
  }, 30_000);
});

describe("visual assertion type", () => {
  test("is exported for engine criteria", () => {
    const error = new VisualAssertionError("blank", { path: "x" });
    expect(error.name).toBe("VisualAssertionError");
    expect(error.detail["path"]).toBe("x");
  });
});
