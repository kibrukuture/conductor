import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = readFileSync(join(process.cwd(), "src/app/status-card.html"), "utf8");

describe("status accessibility", () => {
  test("the board names its regions and announces the active plan", () => {
    expect(PAGE).toContain('aria-label="Filter board"');
    expect(PAGE).toContain('aria-label="Finish stages"');
    expect(PAGE).toContain('aria-live="polite"');
    expect(PAGE).toContain('role="dialog"');
    expect(PAGE).toContain('aria-modal="true"');
  });

  test("steps and drafts carry stable test and screen-reader hooks", () => {
    expect(PAGE).toContain("data-plan-id");
    expect(PAGE).toContain("data-step-id");
    expect(PAGE).toContain("data-draft-id");
    expect(PAGE).toContain("aria-label=${() => step.status}");
  });

  test("focus is visible and motion can be reduced", () => {
    expect(PAGE).toContain("button:focus-visible");
    expect(PAGE).toContain("outline: 2px solid var(--run)");
    expect(PAGE).toContain("prefers-reduced-motion");
  });
});
