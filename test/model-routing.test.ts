import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime, type RuntimeAdapter, type WorkspaceRef } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, rows as rowsOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function setup(runtime?: RuntimeAdapter) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-model-"));
  const fake = new FakeRuntime({ now: () => clock.now() });
  fake.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime: runtime ?? fake,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, seatAllocation: false, graphAdmission: false } },
    ownerId: "daemon-a",
    workspaceRoot: root,
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "m", rootPath: root }),
    "conductor.registerWorkspace({ name:  m , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, fake, conductor, root, session };
}

async function runStep(ctx: ReturnType<typeof setup>, model?: string) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.session.id,
    title: "p",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [], model }],
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
  await ctx.conductor.tick();
  return plan;
}

describe("per-step model routing", () => {
  test("the model is persisted on the step", () => {
    const ctx = setup();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [], model: "openrouter/some-model" }],
    });
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").model).toBe(
      "openrouter/some-model",
    );
  });

  test("a step with a model switches the session model", async () => {
    const ctx = setup();
    await runStep(ctx, "openrouter/some-model");
    expect(ctx.fake.modelSwitches).toEqual([{ sessionId: "rt-1", model: "openrouter/some-model" }]);
    const audit = rowsOf<{
      action: string;
    }>(ctx.db.query("SELECT action FROM audit_log WHERE action = 'session.model_switched'").all());
    expect(audit.length).toBe(1);
  });

  test("a step without a model never switches", async () => {
    const ctx = setup();
    await runStep(ctx);
    expect(ctx.fake.modelSwitches).toEqual([]);
  });

  test("an adapter without switchModel still dispatches, and the skip is audited", async () => {
    const base = new FakeRuntime();
    base.addSession("rt-1", "ws");
    const noSwitch: RuntimeAdapter = {
      id: base.id,
      listSessions: (workspace: WorkspaceRef) => base.listSessions(workspace),
      getSession: (id) => base.getSession(id),
      sendPrompt: (sessionId, prompt, options) => base.sendPrompt(sessionId, prompt, options),
      interrupt: (sessionId) => base.interrupt(sessionId),
      replyPermission: (sessionId, requestId, decision) => base.replyPermission(sessionId, requestId, decision),
      subscribeEvents: () => base.subscribeEvents(),
      capabilities: () => base.capabilities(),
    };
    const ctx = setup(noSwitch);
    const plan = await runStep(ctx, "openrouter/some-model");
    const steps = getPlanSteps(ctx.db, plan.id);
    expect(mustExist(steps[0], "steps[0]").status).not.toBe("pending");
    const audit = rowsOf<{
      action: string;
    }>(ctx.db.query("SELECT action FROM audit_log WHERE action = 'session.model_unsupported'").all());
    expect(audit.length).toBe(1);
  });
});
