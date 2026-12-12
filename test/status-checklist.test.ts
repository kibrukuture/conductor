import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { statusSnapshot } from "#src/app/status-card.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const PAGE = readFileSync(join(process.cwd(), "src/app/status-card.html"), "utf8");

describe("status checklist", () => {
  test("the board renders numbered steps, files, timeline and drafts", () => {
    expect(PAGE).toContain("data-plan-id");
    expect(PAGE).toContain("data-step-id");
    expect(PAGE).toContain("data-draft-id");
    expect(PAGE).toContain("Steps");
    expect(PAGE).toContain("Files");
    expect(PAGE).toContain("Timeline");
    expect(PAGE).toContain("Finish stages");
    expect(PAGE).toContain("Delete this plan?");
    expect(PAGE).toContain("toggleDraft");
  });

  test("filters and draft expansion are client state", () => {
    expect(PAGE).toContain('view() === "drafts"');
    expect(PAGE).toContain("setShowAll");
    expect(PAGE).toContain("openDrafts");
    expect(PAGE).toContain("setInterval(() => setClock(Date.now()), 1000)");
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
