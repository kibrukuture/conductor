import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESIGN_SECTIONS, designReviewSections } from "#src/capabilities/compaction/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function harness(verdict: (sections: readonly string[]) => Record<string, unknown>) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-design-"));
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      prompts.push(prompt);
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
      if (key === "p1") {
        writeFileSync(join(root, "page.html"), "<html></html>");
        mkdirSync(join(root, "evidence"), { recursive: true });
        writeFileSync(join(root, "evidence", "p1.png"), Buffer.alloc(16, 7));
      }
      if (key === "verdict") {
        const path = /(\.conductor\/verdicts\/[\w]+\.json)/.exec(prompt)?.[1];
        if (path) {
          mkdirSync(join(root, ".conductor", "verdicts"), { recursive: true });
          writeFileSync(join(root, path), JSON.stringify(verdict(DESIGN_SECTIONS)));
        }
      }
    },
  });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({ db, clock, runtime, ownerId: "daemon-a", workspaceRoot: root });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "d", rootPath: root }),
    "conductor.registerWorkspace({ name:  d , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "parent",
    goal: "g",
    steps: [
      {
        key: "p1",
        title: "restyle the dock",
        description: "d",
        acceptance: [
          { kind: "file", path: "page.html", exists: true },
          { kind: "artifact", path: "evidence/p1.png", mediaType: "image/png", minBytes: 8 },
        ],
        verifyWith: { rubric: "design review of the dock layout" },
        maxAttempts: 1,
      },
    ],
  });
  return { db, conductor, plan, prompts };
}

const complete = (sections: readonly string[]) =>
  Object.fromEntries(sections.map((section) => [section, `${section} looks fine`]));

describe("design review in the verifier", () => {
  test("the checklist reaches the verifier prompt", async () => {
    const { conductor, plan, prompts } = harness(() => ({
      pass: true,
      reasons: [],
      findings: complete(DESIGN_SECTIONS),
    }));
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    for (let i = 0; i < 10 && getPlan(conductor.db, plan.id)?.status !== "done"; i++) await conductor.tick();
    const verifierPrompt = prompts.find((prompt) => prompt.includes("verdict: Independent review"));
    expect(verifierPrompt).toBeDefined();
    expect(mustExist(verifierPrompt, "verifierPrompt")).toContain("Design review sections");
    for (const section of DESIGN_SECTIONS) expect(mustExist(verifierPrompt, "verifierPrompt")).toContain(section);
  });

  test("a verdict missing a section fails", async () => {
    const { conductor, plan, db } = harness(() => {
      const findings = complete(DESIGN_SECTIONS);
      delete findings["motion"];
      return { pass: true, reasons: [], findings };
    });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    for (let i = 0; i < 10; i++) await conductor.tick();
    const child = mustExist(
      mustExistRow(
        rowOf<{ id: string }>(db.query("SELECT id FROM plans WHERE parent_plan_id = ?").get(plan.id)),
        "row",
      ),
      "db.query( SELECT id FROM plans WHERE parent_plan_i",
    );
    expect(mustExist(getPlanSteps(db, child.id)[0], "getPlanSteps(db, child.id)[0]").status).toBe("blocked");
  });

  test("a complete verdict passes and the parent completes", async () => {
    const { conductor, plan } = harness(() => ({ pass: true, reasons: [], findings: complete(DESIGN_SECTIONS) }));
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    for (let i = 0; i < 12 && getPlan(conductor.db, plan.id)?.status !== "done"; i++) await conductor.tick();
    expect(mustExist(getPlan(conductor.db, plan.id), "getPlan(conductor.db, plan.id)").status).toBe("done");
    expect(mustExist(getPlanSteps(conductor.db, plan.id)[0], "getPlanSteps(conductor.db, plan.id)[0]").status).toBe(
      "done",
    );
  });

  test("a non-design rubric skips the checklist", () => {
    expect(designReviewSections("the migration is reversible", false)).toEqual([]);
    expect(designReviewSections("the migration is reversible", true).length).toBe(DESIGN_SECTIONS.length);
    expect(designReviewSections("the dock layout", false).length).toBe(DESIGN_SECTIONS.length);
  });
});
