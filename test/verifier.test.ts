import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function harness(verdict: { pass: boolean; reasons: string[] }) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-verifier-"));
  const prompts: string[] = [];
  const sessions: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (sessionId, prompt) => {
      prompts.push(prompt);
      sessions.push(sessionId);
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
      if (key === "p1") writeFileSync(join(root, "work.txt"), "done");
      if (key === "verdict") {
        const path = /(\.conductor\/verdicts\/[\w]+\.json)/.exec(prompt)?.[1];
        if (path) {
          mkdirSync(join(root, ".conductor", "verdicts"), { recursive: true });
          writeFileSync(join(root, path), JSON.stringify(verdict));
        }
      }
    },
  });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({ db, clock, runtime, ownerId: "daemon-a", workspaceRoot: root });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "v", rootPath: root }),
    "conductor.registerWorkspace({ name:  v , rootPath:",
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
        title: "build the thing",
        description: "write work.txt",
        acceptance: [{ kind: "file", path: "work.txt", contains: "done" }],
        verifyWith: { rubric: "work.txt exists and contains done" },
        maxAttempts: 2,
      },
    ],
  });
  return { db, conductor, plan, prompts, sessions, root };
}

async function approve(conductor: Conductor, planId: string) {
  const submitted = conductor.submitPlan(planId);
  await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
}

describe("verifier child", () => {
  test("a passing verdict completes the parent, in a different session", async () => {
    const ctx = harness({ pass: true, reasons: [] });
    await approve(ctx.conductor, ctx.plan.id);
    for (let i = 0; i < 20 && getPlan(ctx.db, ctx.plan.id)?.status !== "done"; i++) await ctx.conductor.tick();
    expect(mustExist(getPlan(ctx.db, ctx.plan.id), "getPlan(ctx.db, ctx.plan.id)").status).toBe("done");
    expect(mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]").status).toBe("done");
    // The parent ran in rt-1 and the review in a session created for it.
    expect(new Set(ctx.sessions).size).toBe(2);
    const parentIndex = ctx.prompts.findIndex((p) => p.includes("p1: build the thing"));
    const verdictIndex = ctx.prompts.findIndex((p) => p.includes("verdict: Independent review"));
    expect(parentIndex).toBeGreaterThanOrEqual(0);
    expect(verdictIndex).toBeGreaterThan(parentIndex);
    expect(ctx.sessions[verdictIndex]).not.toBe(ctx.sessions[parentIndex]);
  });

  test("a failing verdict repairs the parent with the reasons", async () => {
    const ctx = harness({ pass: false, reasons: ["missing error handling"] });
    await approve(ctx.conductor, ctx.plan.id);
    for (let i = 0; i < 20 && getPlan(ctx.db, ctx.plan.id)?.status === "active"; i++) await ctx.conductor.tick();
    expect(mustExist(getPlan(ctx.db, ctx.plan.id), "getPlan(ctx.db, ctx.plan.id)").status).not.toBe("done");
    const repaired = ctx.prompts.find((p) => p.includes("Independent review rejected the work"));
    expect(repaired).toBeDefined();
    expect(mustExist(repaired, "repaired")).toContain("missing error handling");
  });
});
