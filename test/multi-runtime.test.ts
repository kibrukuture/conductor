import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

function setup() {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-multi-"));
  const promptsA: string[] = [];
  const promptsB: string[] = [];
  const a = new FakeRuntime({ id: "opencode", now: () => clock.now(), onPrompt: (_s, p) => promptsA.push(p) });
  const b = new FakeRuntime({ id: "t3code", now: () => clock.now(), onPrompt: (_s, p) => promptsB.push(p) });
  a.addSession("rt-a", "ws");
  b.addSession("rt-b", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime: a,
    runtimes: { t3code: b },
    ownerId: "daemon-a",
    workspaceRoot: root,
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "m", rootPath: root }),
    "conductor.registerWorkspace({ name:  m , rootPath:",
  );
  const sessionA = conductor.ensureSession({
    workspaceId: workspace.id,
    runtime: "opencode",
    runtimeSessionId: "rt-a",
  });
  const sessionB = conductor.ensureSession({ workspaceId: workspace.id, runtime: "t3code", runtimeSessionId: "rt-b" });
  conductor.attachSession(sessionA.id, "tester");
  conductor.attachSession(sessionB.id, "tester");
  return { db, clock, a, b, conductor, sessionA, sessionB, promptsA, promptsB, root };
}

const STEPS = [
  { key: "a1", title: "on A", description: "first", acceptance: [] },
  { key: "b1", title: "on B", description: "second", acceptance: [], runtime: "t3code" },
];

describe("multi-runtime routing", () => {
  test("each step is dispatched to its own runtime session", async () => {
    const ctx = setup();
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionA.id, title: "p", goal: "g", steps: STEPS });
    ctx.conductor.submitPlan(plan.id);
    for (let i = 0; i < 10 && ctx.promptsB.length === 0; i++) await ctx.conductor.tick();

    expect(ctx.promptsA.length).toBe(1);
    expect(ctx.promptsA[0]).toContain("a1: on A");
    expect(ctx.promptsB.length).toBe(1);
    expect(ctx.promptsB[0]).toContain("b1: on B");

    const runs = checkedRows(
      z.object({ session_id: z.string() }),
      ctx.db.query("SELECT session_id FROM runs ORDER BY created_at").all(),
    );
    expect(runs.map((r) => r.session_id)).toEqual([ctx.sessionA.id, ctx.sessionB.id]);
  });

  test("an unknown runtime makes the step wait with the reason shown", async () => {
    const ctx = setup();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionA.id,
      title: "p",
      goal: "g",
      steps: [{ key: "x", title: "ghost", description: "d", acceptance: [], runtime: "ghost" }],
    });
    ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.tick();
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    // A setup problem is outside the work: the step waits, ready, and is
    // tried again every tick, so it resumes once the runtime exists.
    expect(step.status).toBe("ready");
    expect(step.dispatch_blocked_json).toContain("unknown runtime");
    const audit = mustExistRow(
      checkedRow(
        z.object({ after_json: z.string() }),
        ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'dispatch.blocked'").get(),
      ),
      "row",
    );
    expect(audit.after_json).toContain("unknown runtime");
  });

  test("a runtime with no session in the workspace makes the step wait with a reason", async () => {
    const ctx = setup();
    // Detach B so it is not a candidate.
    ctx.conductor.detachSession(ctx.sessionB.id, "tester");
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionA.id,
      title: "p",
      goal: "g",
      steps: [mustExist(STEPS[1], "STEPS[1]")],
    });
    ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.tick();
    const waiting = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    expect(waiting.status).toBe("ready");
    expect(waiting.dispatch_blocked_json).toContain("runtime_unknown");
  });
});
