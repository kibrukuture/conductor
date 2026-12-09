import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = readFileSync(join(process.cwd(), "src/app/status-card.html"), "utf8");

describe("status accessibility", () => {
  test("the plan header is a native button that reports expansion", () => {
    expect(PAGE).toContain('<button class="plan-head" type="button"');
    expect(PAGE).toContain("aria-expanded=");
    expect(PAGE).toContain("aria-controls=");
    expect(PAGE).toContain("onClick=${() => togglePlan(plan())}");
  });

  test("only the active plan marks its current step", () => {
    expect(PAGE).toContain('plan().status === "active" && plan().currentStepId === step().id');
  });

  test("the checkbox is a 14px CSS control with an accessible state", () => {
    expect(PAGE).toContain('role="checkbox"');
    expect(PAGE).toContain("aria-checked=");
    expect(PAGE).toContain("width: 14px; height: 14px");
    expect(PAGE).toContain(".check.checked");
    expect(PAGE).toContain(".check.mixed");
    expect(PAGE).toContain(".check.warn");
    expect(["✅", "❌", "⚠️", "✔", "✖"].some((glyph) => PAGE.includes(glyph))).toBe(false);
  });

  test("focus is visible and the checklist sits on the 8px grid", () => {
    expect(PAGE).toContain(".plan-head:focus-visible");
    expect(PAGE).toContain("outline: 2px solid var(--run)");
    expect(PAGE).toContain("gap: 8px");
    expect(PAGE).toContain("min-height: 48px");
  });
});
