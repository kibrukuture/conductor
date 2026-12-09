import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { defaultTestFiles, findUngatedProofTests, HEAVY_TEST_FILES, runCheck } from "#scripts/default-suite.ts";
import { type BrowserActionPage, type BrowserPort, runDeterministicDogfood } from "#src/capabilities/browser/index.ts";
import { browserProofSkipReason } from "#test/browser-proof-gate.ts";

function paintColorful(path: string): Promise<void> {
  const width = 8;
  const height = 8;
  const channels = 3;
  const raw = Buffer.alloc(width * height * channels);
  for (let index = 0; index < width * height; index += 1) {
    raw[index * 3] = (index * 37) % 256;
    raw[index * 3 + 1] = (index * 73) % 256;
    raw[index * 3 + 2] = (index * 109) % 256;
  }
  return sharp(raw, { raw: { width, height, channels } })
    .png()
    .toFile(path)
    .then(() => undefined);
}

class FakePage implements BrowserActionPage {
  private text = "Conductor dogfood";
  private inputs = new Map<string, string>();
  private visitCount = 0;

  goto(_url: string): Promise<void> {
    this.visitCount += 1;
    this.text = this.visitCount > 1 ? "idle" : "Conductor dogfood";
    return Promise.resolve();
  }

  click(target: string): Promise<void> {
    if (target === "#apply") this.text = `applied ${this.inputs.get("#name") ?? ""}`;
    return Promise.resolve();
  }

  fill(target: string, text: string): Promise<void> {
    this.inputs.set(target, text);
    return Promise.resolve();
  }

  bodyText(): Promise<string> {
    return Promise.resolve(this.text);
  }

  inputValue(target: string): Promise<string> {
    return Promise.resolve(this.inputs.get(target) ?? "");
  }

  waitForVisible(target: string): Promise<void> {
    if (target !== "#banner") return Promise.reject(new Error(`${target} is not visible`));
    return Promise.resolve();
  }

  async screenshot(path: string): Promise<void> {
    await paintColorful(path);
  }
}

const fakeBrowser: BrowserPort = {
  open() {
    return Promise.resolve({ page: new FakePage(), close: () => Promise.resolve() });
  },
};

describe("default suite gate", () => {
  test("the real browser proof is off unless the proof command opts in", () => {
    const saved = process.env["CONDUCTOR_BROWSER_PROOF"];
    delete process.env["CONDUCTOR_BROWSER_PROOF"];
    expect(browserProofSkipReason()).toContain("on demand");

    process.env["CONDUCTOR_BROWSER_PROOF"] = "1";
    expect(browserProofSkipReason()).toBeNull();
    if (saved === undefined) delete process.env["CONDUCTOR_BROWSER_PROOF"];
    else process.env["CONDUCTOR_BROWSER_PROOF"] = saved;
  });

  test("the heavy list partitions the test tree with no overlap or gap", () => {
    const all = readdirSync(join(process.cwd(), "test"))
      .filter((name) => name.endsWith(".test.ts"))
      .sort()
      .map((name) => `test/${name}`);
    const heavy = [...HEAVY_TEST_FILES].sort();
    expect(new Set(heavy).size).toBe(heavy.length);
    expect([...defaultTestFiles(process.cwd()), ...heavy].sort()).toEqual(all);
  });

  test("check runs the default pass and then the heavy pass", async () => {
    const calls: string[] = [];
    const code = await runCheck(
      () => {
        calls.push("default");
        return Promise.resolve(0);
      },
      () => {
        calls.push("heavy");
        return Promise.resolve(0);
      },
    );
    expect(code).toBe(0);
    expect(calls).toEqual(["default", "heavy"]);
  });

  test("check stops before the heavy pass when the default pass fails", async () => {
    const calls: string[] = [];
    const code = await runCheck(
      () => {
        calls.push("default");
        return Promise.resolve(1);
      },
      () => {
        calls.push("heavy");
        return Promise.resolve(0);
      },
    );
    expect(code).toBe(1);
    expect(calls).toEqual(["default"]);
  });

  test("check fails when the heavy pass fails", async () => {
    const calls: string[] = [];
    const code = await runCheck(
      () => {
        calls.push("default");
        return Promise.resolve(0);
      },
      () => {
        calls.push("heavy");
        return Promise.resolve(1);
      },
    );
    expect(code).toBe(1);
    expect(calls).toEqual(["default", "heavy"]);
  });

  test("an ungated browser test is refused and a gated one is allowed", () => {
    const findings = findUngatedProofTests([
      {
        path: "fixture/ungated-browser.test.ts",
        text: 'import { chromium } from "playwright";\nchromium.launch();\n',
      },
      {
        path: "fixture/gated.test.ts",
        text: 'import { browserProofSkipReason } from "#test/browser-proof-gate.ts";\nstartComputerSession();\n',
      },
    ]);
    expect(findings).toEqual(["fixture/ungated-browser.test.ts"]);
  });

  test("the deterministic actions run against a fake browser", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "fake-browser-"));
    const run = await runDeterministicDogfood({
      url: "http://fake/",
      outputDir,
      browser: fakeBrowser,
      actions: [
        { kind: "expectVisible", target: "#banner" },
        { kind: "fill", target: "#name", text: "wedge" },
        { kind: "click", target: "#apply" },
        { kind: "expectText", text: "applied wedge" },
        { kind: "expectValue", target: "#name", text: "wedge" },
      ],
    });
    expect(run.ok).toBe(true);
    expect(run.failure).toBeNull();
    expect(run.actions).toHaveLength(5);
    expect(run.captures.length).toBeGreaterThan(0);
  }, 60_000);
});
