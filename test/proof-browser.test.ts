import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveProofProvider, runBrowserProof } from "#scripts/proof-browser.ts";
import { jsonRecord } from "#test/checked-reads.ts";

describe("browser proof", () => {
  test("the fake provider writes the screenshot, video, cast and manifest", async () => {
    const outputDir = mkdtempSync(join(tmpdir(), "proof-browser-"));
    const manifest = await runBrowserProof({ provider: "fake", outputDir });

    expect(manifest.provider).toBe("fake");
    expect(manifest.ok).toBe(true);
    expect(manifest.artifacts.map((entry) => entry.kind)).toEqual(["screenshot", "video", "cast"]);
    for (const artifact of manifest.artifacts) {
      expect(existsSync(artifact.path)).toBe(true);
      expect(artifact.bytes).toBeGreaterThan(0);
      expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    const written = jsonRecord(readFileSync(join(outputDir, "manifest.json"), "utf8"));
    const artifacts = written["artifacts"];
    expect(Array.isArray(artifacts) ? artifacts.length : 0).toBe(3);
    expect(existsSync(join(outputDir, "proof.cast"))).toBe(true);
  }, 60_000);

  test("an unknown provider is a named failure", () => {
    expect(() => resolveProofProvider(["--provider", "missing"])).toThrow(/unknown browser proof provider: missing/);
  });
});
