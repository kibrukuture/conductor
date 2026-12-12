import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  assertNonBlank,
  assertRegions,
  type FrameSource,
  runWithFailureFrames,
} from "#src/capabilities/visual/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { messageOf, rejectionOf } from "#test/checked-reads.ts";

const HEALTHY = `<!doctype html><html><head><meta charset="utf-8" /><style>
  html, body { margin: 0; background: #101826; color: #e8eef7; font: 20px sans-serif; }
  .ok { position: absolute; left: 0; top: 0; width: 200px; height: 100px; background: #2ea043; }
</style></head><body><div class="ok"></div><p id="state" style="position:absolute;left:16px;top:120px;margin:0">healthy</p></body></html>`;

const FAILED = `<!doctype html><html><head><meta charset="utf-8" /><style>
  html, body { margin: 0; background: #101826; color: #ff7b72; font: 20px sans-serif; }
  .bad { position: absolute; left: 0; top: 0; width: 200px; height: 100px; background: #da3633; }
</style></head><body><div class="bad"></div><p id="state" style="position:absolute;left:16px;top:120px;margin:0">acceptance failed: exit 1</p></body></html>`;

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "conductor-frames-"));
}

describe("failure frames", () => {
  test("a failed step yields a before and an after frame", async () => {
    const dir = workspace();
    let state: "healthy" | "failed" = "healthy";
    const result = await runWithFailureFrames({
      outputDir: join(dir, "frames"),
      name: "ui step / failing",
      includeDom: true,
      render: (): FrameSource => ({ html: state === "healthy" ? HEALTHY : FAILED }),
      run: async () => {
        await Promise.resolve();
        state = "failed";
        throw new Error("acceptance failed: exit 1");
      },
    });

    expect(result.hasPassed).toBe(false);
    expect(result.error).toBe("acceptance failed: exit 1");
    expect(result.after).toBeDefined();
    const beforePath = join(dir, "frames", "ui-step-failing-before.png");
    const afterPath = join(dir, "frames", "ui-step-failing-after.png");
    expect(result.before.path).toBe(beforePath);
    expect(result.after?.path).toBe(afterPath);
    expect(existsSync(beforePath)).toBe(true);
    expect(existsSync(afterPath)).toBe(true);

    const before = await sharp(beforePath).metadata();
    const after = await sharp(afterPath).metadata();
    expect(before.width).toBe(1280);
    expect(after.height).toBe(720);
    expect(result.before.sha256).not.toBe(result.after?.sha256);

    await assertNonBlank(beforePath, { minUniqueColors: 3 });
    await assertNonBlank(afterPath, { minUniqueColors: 3 });
    await assertRegions(beforePath, [
      { name: "healthy block", x: 20, y: 20, width: 120, height: 60, color: "#2ea043", tolerance: 2, minShare: 1 },
    ]);
    await assertRegions(afterPath, [
      { name: "failed block", x: 20, y: 20, width: 120, height: 60, color: "#da3633", tolerance: 2, minShare: 1 },
    ]);
    expect(result.after?.dom).toContain("acceptance failed");
  });

  test("a passing step leaves only the before frame", async () => {
    const dir = workspace();
    const result = await runWithFailureFrames({
      outputDir: dir,
      name: "healthy",
      render: () => ({ html: HEALTHY }),
      run: async () => {},
    });
    expect(result.hasPassed).toBe(true);
    expect(result.after).toBeUndefined();
    expect(existsSync(join(dir, "healthy-before.png"))).toBe(true);
    expect(existsSync(join(dir, "healthy-after.png"))).toBe(false);
  });

  test("both frames keep the same viewport and clock", async () => {
    const dir = workspace();
    const result = await runWithFailureFrames({
      outputDir: dir,
      name: "sized",
      viewport: { width: 640, height: 480 },
      fixedNow: "2026-01-01T00:00:00.000Z",
      render: () => ({ html: HEALTHY }),
      run: async () => {
        await Promise.resolve();
        throw new Error("boom");
      },
    });
    for (const frame of [result.before, result.after]) {
      expect(frame?.width).toBe(640);
      expect(frame?.height).toBe(480);
      const metadata = await sharp(mustExist(frame, "frame").path).metadata();
      expect(metadata.width).toBe(640);
      expect(metadata.height).toBe(480);
    }
  });

  test("a frame with no source is reported, not silently skipped", async () => {
    const dir = workspace();
    const failure = await rejectionOf(
      runWithFailureFrames({
        outputDir: dir,
        name: "empty",
        render: () => ({}),
        run: async () => {},
      }),
    );
    expect(messageOf(failure)).toMatch("frame empty-before has no html or url");
  });

  test("an empty name is rejected", async () => {
    const dir = workspace();
    const failure = await rejectionOf(
      runWithFailureFrames({
        outputDir: dir,
        name: "  ",
        render: () => ({ html: HEALTHY }),
        run: async () => {},
      }),
    );
    expect(messageOf(failure)).toMatch("non-empty name");
  });
});
