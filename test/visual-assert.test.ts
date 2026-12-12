import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  assertAgainstBaseline,
  assertNonBlank,
  assertRegions,
  captureScreenshot,
  compareToBaseline,
  imageStats,
  VisualAssertionError,
} from "#src/capabilities/visual/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { rejectionOf } from "#test/checked-reads.ts";

const BLOCKS = `<!doctype html>
<html><head><meta charset="utf-8" /><style>
  html, body { margin: 0; background: #101826; }
  .a { position: absolute; left: 0; top: 0; width: 200px; height: 100px; background: #1f6feb; }
  .b { position: absolute; left: 200px; top: 0; width: 200px; height: 100px; background: #2ea043; }
  .c { position: absolute; left: 0; top: 100px; width: 400px; height: 100px; background: #d29922; }
</style></head><body><div class="a"></div><div class="b"></div><div class="c"></div></body></html>`;

const CHANGED = BLOCKS.replace("#2ea043", "#a371f7");

const REGIONS = [
  { name: "blue block", x: 20, y: 20, width: 120, height: 60, color: "#1f6feb", tolerance: 2, minShare: 1 },
  { name: "green block", x: 220, y: 20, width: 120, height: 60, color: "#2ea043", tolerance: 2, minShare: 1 },
  { name: "amber block", x: 20, y: 120, width: 120, height: 60, color: "#d29922", tolerance: 2, minShare: 1 },
];

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "conductor-assert-"));
}

async function capture(html: string, path: string, width = 1280, height = 720): Promise<void> {
  await captureScreenshot({ html, outputPath: path, viewport: { width, height } });
}

describe("visual assertions", () => {
  test("a rendered page is non-blank and reports its color spread", async () => {
    const dir = workspace();
    const path = join(dir, "blocks.png");
    await capture(BLOCKS, path);
    const stats = await assertNonBlank(path, { minUniqueColors: 4 });
    expect(stats.width).toBe(1280);
    expect(stats.uniqueColors).toBeGreaterThan(3);
    expect(stats.dominantShare).toBeGreaterThan(0.5);
    expect(stats.dominantShare).toBeLessThan(0.99);
  }, 30_000);

  test("a blank page fails the non-blank assertion", async () => {
    const dir = workspace();
    const path = join(dir, "blank.png");
    await capture("<!doctype html><html><body></body></html>", path);
    const stats = await imageStats(path);
    expect(stats.uniqueColors).toBe(1);
    const failure = await rejectionOf(assertNonBlank(path));
    expect(failure).toBeInstanceOf(VisualAssertionError);
  }, 30_000);

  test("expected regions match their colors, and a wrong color is rejected", async () => {
    const dir = workspace();
    const path = join(dir, "blocks.png");
    await capture(BLOCKS, path);
    await assertRegions(path, REGIONS);
    const wrong = [{ ...mustExist(REGIONS[1], "REGIONS[1]"), color: "#ff0000" }];
    const failure = await rejectionOf(assertRegions(path, wrong));
    expect(failure).toBeInstanceOf(VisualAssertionError);
    expect(failure instanceof VisualAssertionError ? failure.message : "").toContain("green block");
    const second = await rejectionOf(
      assertRegions(path, [{ ...mustExist(REGIONS[0], "REGIONS[0]"), x: 1200, width: 200 }]),
    );
    expect(second).toBeInstanceOf(VisualAssertionError);
  }, 30_000);

  test("an identical render diffs to zero against its baseline", async () => {
    const dir = workspace();
    const baseline = join(dir, "baseline.png");
    const actual = join(dir, "actual.png");
    await capture(BLOCKS, baseline);
    copyFileSync(baseline, actual);
    const result = await compareToBaseline(actual, baseline, { diffPath: join(dir, "diff.png") });
    expect(result.hasPassed).toBe(true);
    expect(result.diffPixels).toBe(0);
    expect(result.ratio).toBe(0);
    expect(existsSync(join(dir, "diff.png"))).toBe(false);
  }, 30_000);

  test("a changed render fails, reports the ratio and writes a diff image", async () => {
    const dir = workspace();
    const baseline = join(dir, "baseline.png");
    const actual = join(dir, "actual.png");
    const diffPath = join(dir, "diff", "blocks-diff.png");
    await capture(BLOCKS, baseline);
    await capture(CHANGED, actual);
    const result = await compareToBaseline(actual, baseline, { diffPath });
    expect(result.hasPassed).toBe(false);
    expect(result.ratio).toBeGreaterThan(0.001);
    expect(result.diffPixels).toBeGreaterThan(0);
    expect(result.diffPath).toBe(diffPath);
    expect(existsSync(diffPath)).toBe(true);
    const metadata = await sharp(diffPath).metadata();
    expect(metadata.width).toBe(1280);
    expect(metadata.height).toBe(720);
    const failure = await rejectionOf(assertAgainstBaseline(actual, baseline));
    expect(failure).toBeInstanceOf(VisualAssertionError);
  }, 30_000);

  test("a size change is a regression, not a scaled comparison", async () => {
    const dir = workspace();
    const baseline = join(dir, "baseline.png");
    const actual = join(dir, "small.png");
    await capture(BLOCKS, baseline);
    await capture(BLOCKS, actual, 640, 480);
    const result = await compareToBaseline(actual, baseline);
    expect(result.hasPassed).toBe(false);
    expect(result.reason).toContain("size changed");
    expect(result.ratio).toBe(1);
  }, 30_000);
});
