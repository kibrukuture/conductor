import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime, type RuntimeAdapter } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, rows as rowsOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

function setup(options: { usage?: { tokens: number; limit?: number } | null; noContextUsage?: boolean } = {}) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-context-"));
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => prompts.push(prompt),
  });
  runtime.addSession("rt-1", "ws");
  if (options.usage) runtime.setContextUsage("rt-1", options.usage);
  const adapter: RuntimeAdapter = options.noContextUsage
    ? {
        id: runtime.id,
        listSessions: (workspace) => runtime.listSessions(workspace),
        getSession: (id) => runtime.getSession(id),
        sendPrompt: (sessionId, prompt, opts) => runtime.sendPrompt(sessionId, prompt, opts),
        interrupt: (sessionId) => runtime.interrupt(sessionId),
        replyPermission: (sessionId, requestId, decision) => runtime.replyPermission(sessionId, requestId, decision),
        subscribeEvents: () => runtime.subscribeEvents(),
        capabilities: () => runtime.capabilities(),
      }
    : runtime;
  const conductor = new Conductor({
    db,
    clock,
    runtime: adapter,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, seatAllocation: false, graphAdmission: false },
      continuation: { contextPressureRatio: 0.8 },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "c", rootPath: root }),
    "conductor.registerWorkspace({ name:  c , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, session, prompts };
}

async function startPlan(ctx: ReturnType<typeof setup>) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.session.id,
    title: "p",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
  return plan;
}

describe("context pressure", () => {
  test("high usage forces a handoff note on the next prompt and clears the flag", async () => {
    const ctx = setup({ usage: { tokens: 900, limit: 1000 } });
    const plan = await startPlan(ctx);
    await ctx.conductor.tick();
    expect(ctx.prompts[0]).toContain("Context pressure");
    expect(
      mustExist(getSession(ctx.db, ctx.session.id), "getSession(ctx.db, ctx.session.id)").force_handoff_at,
    ).toBeNull();
    const audit = rowsOf<{
      action: string;
    }>(ctx.db.query("SELECT action FROM audit_log WHERE action = 'session.context_pressure'").all());
    expect(audit.length).toBe(1);
    expect(plan.id).toBeTruthy();
  });

  test("low usage does not", async () => {
    const ctx = setup({ usage: { tokens: 100, limit: 1000 } });
    await startPlan(ctx);
    await ctx.conductor.tick();
    expect(ctx.prompts[0]).not.toContain("Context pressure");
    expect(
      mustExist(getSession(ctx.db, ctx.session.id), "getSession(ctx.db, ctx.session.id)").force_handoff_at,
    ).toBeNull();
  });

  test("a runtime without contextUsage is a no-op", async () => {
    const ctx = setup({ noContextUsage: true });
    await startPlan(ctx);
    await ctx.conductor.tick();
    expect(ctx.prompts[0]).not.toContain("Context pressure");
    expect(await ctx.conductor.checkContextPressure()).toBe(0);
  });

  test("usage without a limit is ignored", async () => {
    const ctx = setup({ usage: { tokens: 900 } });
    await startPlan(ctx);
    await ctx.conductor.tick();
    expect(ctx.prompts[0]).not.toContain("Context pressure");
  });

  test("the flag stays set while dispatch is blocked by an in-flight run", async () => {
    const ctx = setup({ usage: { tokens: 950, limit: 1000 } });
    await startPlan(ctx);
    await ctx.conductor.tick(); // dispatches s1 with the note, clears the flag
    expect(ctx.prompts[0]).toContain("Context pressure");
    expect(
      mustExist(getSession(ctx.db, ctx.session.id), "getSession(ctx.db, ctx.session.id)").force_handoff_at,
    ).toBeNull();

    // Re-flag it. The run is still in flight, so nothing is sent and it stays.
    ctx.db.query("UPDATE sessions SET force_handoff_at = 123 WHERE id = ?").run(ctx.session.id);
    await ctx.conductor.tick();
    expect(mustExist(getSession(ctx.db, ctx.session.id), "getSession(ctx.db, ctx.session.id)").force_handoff_at).toBe(
      123,
    );
  });
});
