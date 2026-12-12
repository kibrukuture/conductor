import { describe, expect, test } from "bun:test";
import { type BrowserCandidate, browserCandidates, chooseBrowser } from "#src/capabilities/visual/index.ts";
import { ConductorError } from "#src/shared/core.ts";

describe("browser resolution", () => {
  test("Playwright is the first candidate and a missing download falls back", () => {
    const candidates = browserCandidates();
    expect(candidates[0]?.kind).toBe("playwright");
    const fallback = chooseBrowser([
      { kind: "playwright", executable: "/nonexistent/playwright-chromium", origin: "playwright chromium" },
      { kind: "system", executable: "/bin/echo", origin: "system browser (test)" },
    ]);
    expect(fallback.kind).toBe("system");
    expect(fallback.executable).toBe("/bin/echo");
  });

  test("when nothing exists the error names every path that was tried", () => {
    const candidates: BrowserCandidate[] = [
      { kind: "playwright", executable: "/nonexistent/a", origin: "playwright chromium" },
      { kind: "system", executable: "/nonexistent/b", origin: "system browser (test)" },
    ];
    let error: unknown = null;
    try {
      chooseBrowser(candidates);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConductorError);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("/nonexistent/a");
    expect(message).toContain("/nonexistent/b");
  });
});
