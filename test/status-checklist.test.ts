import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { statusSnapshot } from "#src/app/status-card.ts";
import { makeCtx } from "#test/helpers.ts";

const PAGE = readFileSync(join(process.cwd(), "src/app/status-card.html"), "utf8");

describe("status checklist", () => {
  test("the page renders expandable plan steps with proof checkboxes", () => {
    expect(PAGE).toContain('class="plan-head"');
    expect(PAGE).toContain("aria-expanded");
    expect(PAGE).toContain("aria-controls");
    expect(PAGE).toContain('role="checkbox"');
    expect(PAGE).toContain("aria-checked");
    expect(PAGE).toContain("data-step-id");
    expect(PAGE).toContain("aria-current");
    expect(PAGE).toContain("stepSub");
    expect(PAGE).toContain("step.check");
    expect(PAGE).toContain("steps-");
  });

  test("the page keeps the active plan open and the others collapsed", () => {
    expect(PAGE).toContain('?? plan.status === "active"');
    expect(PAGE).toContain("togglePlan");
    expect(PAGE).toContain('"display:none"');
  });

  test("a plan snapshot carries the steps the checklist renders", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "checklist",
      goal: "g",
      steps: [
        { key: "s1", title: "one", description: "d", acceptance: [{ kind: "command", command: "true" }] },
        {
          key: "s2",
          title: "two",
          description: "d",
          dependsOn: ["s1"],
          acceptance: [{ kind: "command", command: "true" }],
        },
      ],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    const view = statusSnapshot(ctx.conductor).plans[0];
    expect(view?.steps).toHaveLength(2);
    expect(view?.steps[0]?.key).toBe("s1");
    expect(view?.steps[0]?.truth).toBe("none");
    expect(view?.currentStepId).toBeTruthy();
  });
});
