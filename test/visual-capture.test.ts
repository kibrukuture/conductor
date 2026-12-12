import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { captureScreenshot } from "#src/capabilities/visual/index.ts";
import { ConductorError } from "#src/shared/core.ts";
import { rejectionOf } from "#test/checked-reads.ts";

const FIXTURE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { margin: 0; background: #101826; color: #e8eef7; font-family: sans-serif; }
      header { padding: 24px; background: #1f6feb; font-size: 28px; }
      main { padding: 24px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
      .card { background: #1b2636; border: 1px solid #33507a; border-radius: 8px; padding: 16px; }
      .swatch { width: 100%; height: 96px; border-radius: 6px; background: #2ea043; }
    </style>
  </head>
  <body>
    <header>Conductor visual capture</header>
    <main>
      <section class="card"><h2>Clock</h2><p id="clock"></p></section>
      <section class="card"><h2>Data</h2><p id="data"></p><p id="rand"></p></section>
      <section class="card"><h2>Swatch</h2><div class="swatch"></div></section>
    </main>
    <script>
      document.getElementById("clock").textContent = new Date().toISOString();
      document.getElementById("data").textContent = "step-3 verification";
      document.getElementById("rand").textContent = String(Math.random());
    </script>
  </body>
</html>`;

function workspace(): string {
  return mkdtempSync(join(tmpdir(), "conductor-visual-"));
}

describe("visual capture", () => {
  test("freezes the clock and renders the same bytes twice", async () => {
    const dir = workspace();
    const first = await captureScreenshot({
      html: FIXTURE,
      outputPath: join(dir, "first.png"),
      fixedNow: "2026-01-01T00:00:00.000Z",
      includeDom: true,
    });
    expect(first.dom).toContain("2026-01-01T00:00:00.000Z");
    const random = /id="rand">([^<]+)</.exec(first.dom ?? "")?.[1];
    expect(random).toBeTruthy();
    // Real time has moved between the captures; clock and random must not.
    await Bun.sleep(25);
    const second = await captureScreenshot({
      html: FIXTURE,
      outputPath: join(dir, "second.png"),
      fixedNow: "2026-01-01T00:00:00.000Z",
      includeDom: true,
    });
    expect(second.dom).toContain(`id="rand">${random}<`);
    expect(first.width).toBe(1280);
    expect(first.height).toBe(720);
    expect(first.bytes).toBeGreaterThan(1_000);
    expect(second.sha256).toBe(first.sha256);
  }, 30_000);

  test("honours the requested viewport and creates the output directory", async () => {
    const dir = workspace();
    const path = join(dir, "nested", "deeper", "shot.png");
    const result = await captureScreenshot({
      html: FIXTURE,
      outputPath: path,
      viewport: { width: 640, height: 480 },
    });
    expect(existsSync(path)).toBe(true);
    const metadata = await sharp(path).metadata();
    expect(metadata.width).toBe(640);
    expect(metadata.height).toBe(480);
    expect(result.path).toBe(path);
  }, 30_000);

  test("a blank page is different evidence from a rendered one", async () => {
    const dir = workspace();
    const rendered = await captureScreenshot({
      html: FIXTURE,
      outputPath: join(dir, "rendered.png"),
    });
    const blank = await captureScreenshot({
      html: "<!doctype html><html><body></body></html>",
      outputPath: join(dir, "blank.png"),
    });
    expect(blank.sha256).not.toBe(rendered.sha256);
  }, 30_000);

  test("rejects a capture with no source", async () => {
    const dir = workspace();
    const failure = await rejectionOf(captureScreenshot({ outputPath: join(dir, "none.png") }));
    expect(failure).toBeInstanceOf(ConductorError);
    expect(failure instanceof ConductorError && failure.code).toBe("invalid_input");
  }, 30_000);
});
