import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConductorConfig, DEFAULT_CONFIG } from "../src/config";
import { FixedClock } from "../src/core";
import { openDatabase } from "../src/db";
import { listRuns } from "../src/domain";
import { FakeRuntime } from "../src/runtime";
import { Conductor } from "../src/service";

function setup(busyMode: "wait" | "queue") {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-queue-"));
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: { ...DEFAULT_CONFIG, dispatch: { busyMode } } as ConductorConfig,
  });
  const workspace = conductor.registerWorkspace({ name: "q", rootPath: root })!;
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "p",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  const submitted = conductor.submitPlan(plan.id);
  runtime.setSessionStatus("rt-1", "busy");
  return { db, conductor, plan, submitted, runtime };
}

describe("dispatch into a busy chat", () => {
  test("wait mode leaves the step alone while the chat is busy", async () => {
    const ctx = setup("wait");
    await ctx.conductor.decide(ctx.submitted.approval!.id, "approved", "tester");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    expect(listRuns(ctx.db).length).toBe(0);
  });

  test("queue mode dispatches behind the running turn", async () => {
    const ctx = setup("queue");
    await ctx.conductor.decide(ctx.submitted.approval!.id, "approved", "tester");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
    const runs = listRuns(ctx.db);
    expect(runs.length).toBe(1);
    expect(runs[0]!.status).toBe("running");
  });

  test("at most one queued run per session", async () => {
    const ctx = setup("queue");
    await ctx.conductor.decide(ctx.submitted.approval!.id, "approved", "tester");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    expect(listRuns(ctx.db).length).toBe(1);
  });
});
