import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { probeRuntimeHealth } from "#src/capabilities/sessions/index.ts";
import { getSession } from "#src/engine/store.ts";
import type { PromptOptions, RunHandle, WorkspaceRef } from "#src/runtime/runtime/types.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, FixedClock, mustExist } from "#src/shared/core.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

/** A runtime whose project listing fails although its conversations work, as T3 did for a new folder. */
class UnlistedRuntime extends FakeRuntime {
  listError: Error | null = new Error("No T3 Code project matches");
  prompts: string[] = [];

  override async listSessions(workspace: WorkspaceRef) {
    if (this.listError) throw this.listError;
    return super.listSessions(workspace);
  }

  override sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    this.prompts.push(sessionId);
    return super.sendPrompt(sessionId, prompt, options);
  }
}

class UnstoppableRuntime extends FakeRuntime {
  override interrupt(): Promise<void> {
    return Promise.reject(new Error("t3 has no interrupt"));
  }
}

function auditCount(ctx: TestCtx, action: string): number {
  return (
    checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action))?.n ?? 0
  );
}

function startPlan(ctx: TestCtx): string {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "p",
    goal: "g",
    steps: [{ key: "k1", title: "one", description: "d", acceptance: [] }],
  });
  ctx.conductor.submitPlan(plan.id);
  return plan.id;
}

function blockedText(ctx: TestCtx): string {
  return (
    checkedRow(
      z.object({ dispatch_blocked_json: z.string().nullable() }),
      ctx.db.query("SELECT dispatch_blocked_json FROM steps").get(),
    )?.dispatch_blocked_json ?? ""
  );
}

describe("proof that the runtime works", () => {
  test("an event it sent ends the wait at once, without a probe", async () => {
    const runtime = new UnlistedRuntime();
    const ctx = makeCtx({ attach: true, runtime });
    startPlan(ctx);
    await ctx.conductor.probeRuntimeHealth(ctx.clock.now());
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    // The wait says what it waits for, and since when.
    expect(blockedText(ctx)).toContain("No T3 Code project matches");
    expect(blockedText(ctx)).toContain(`"since":${ctx.clock.now()}`);

    ctx.conductor.ingestRuntimeEvent({
      source: runtime.id,
      sourceEventId: "e-1",
      type: "turn_completed",
      payload: { sessionId: "rt-other" },
      receivedAt: ctx.clock.now(),
    });
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
    expect(auditCount(ctx, "session.reconnected")).toBe(1);
  });

  test("an event that reports a runtime failure is no proof", async () => {
    const runtime = new UnlistedRuntime();
    const ctx = makeCtx({ attach: true, runtime });
    await ctx.conductor.probeRuntimeHealth(ctx.clock.now());
    ctx.conductor.ingestRuntimeEvent({
      source: runtime.id,
      sourceEventId: "e-1",
      type: "run_failed",
      payload: { sessionId: "rt-1", runtimeFailure: "turn_broken" },
      receivedAt: ctx.clock.now(),
    });
    expect(ctx.conductor.health.isUnhealthy(runtime.id)).toBe(true);
  });

  test("a one-time failure costs two seconds, not a minute", async () => {
    const runtime = new UnlistedRuntime();
    const ctx = makeCtx({ attach: true, runtime });
    startPlan(ctx);
    await ctx.conductor.probeRuntimeHealth(ctx.clock.now());
    runtime.listError = null;
    ctx.clock.advance(2000);
    await ctx.conductor.probeRuntimeHealth(ctx.clock.now());
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
  });
});

describe("who has to wait", () => {
  test("a turn the provider broke off holds its own conversation, not the runtime", async () => {
    const runtime = new UnlistedRuntime();
    runtime.listError = null;
    const ctx = makeCtx({ attach: true, runtime });
    runtime.scriptSession("rt-1", [
      { outcome: "fail", payload: { error: "API Error: 529 overloaded", runtimeFailure: "turn_broken" } },
    ]);
    startPlan(ctx);
    await ctx.conductor.tick();
    await ctx.conductor.tick();
    expect(runtime.prompts).toHaveLength(1);
    expect(ctx.conductor.health.isUnhealthy(runtime.id)).toBe(false);
    expect(blockedText(ctx)).toContain("529 overloaded");
    expect(
      checkedRow(z.object({ attempt_count: z.number() }), ctx.db.query("SELECT attempt_count FROM steps").get())
        ?.attempt_count,
    ).toBe(0);
    // The wait ends by itself: trying again is the only way to know.
    ctx.clock.advance(2000);
    await ctx.conductor.tick();
    expect(runtime.prompts).toHaveLength(2);
  });

  test("a lost conversation is replaced on the next tick", async () => {
    const runtime = new UnlistedRuntime();
    runtime.listError = null;
    const ctx = makeCtx({ attach: true, runtime });
    startPlan(ctx);
    await ctx.conductor.tick();
    ctx.conductor.ingestRuntimeEvent({
      source: runtime.id,
      sourceEventId: "gone-1",
      type: "run_failed",
      payload: { sessionId: "rt-1", error: "thread not found", runtimeFailure: "thread_missing" },
      receivedAt: ctx.clock.now(),
    });
    runtime.deleteSession("rt-1");
    ctx.clock.advance(1000);
    await ctx.conductor.tick();
    ctx.clock.advance(1000);
    await ctx.conductor.tick();
    expect(getSession(ctx.db, ctx.sessionId)?.runtime_session_id).not.toBe("rt-1");
  });

  test("a turn that cannot be stopped leaves its conversation behind instead of holding the plan for good", async () => {
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new UnstoppableRuntime({ now: () => clock.now() });
    const ctx = makeCtx({ attach: true, runtime, clock });
    const planId = startPlan(ctx);
    await ctx.conductor.dispatchReadySteps();
    const step = mustExist(
      checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ?").get(planId)),
      "step",
    );
    runtime.setSessionStatus("rt-1", "busy");
    runtime.setLastActivity("rt-1", clock.now());
    clock.advance(DEFAULT_CONFIG.daemon.stallMs + 1000);
    expect(await ctx.conductor.reapStalledRuns()).toBe(1);
    expect(getLatestRunForStep(ctx.db, step.id)?.status).toBe("failed");
    expect(auditCount(ctx, "session.thread_abandoned")).toBe(1);
    await ctx.conductor.rematerializeLostSessions();
    expect(getSession(ctx.db, ctx.sessionId)?.runtime_session_id).not.toBe("rt-1");
    // Once is enough: the new conversation is kept.
    expect((await ctx.conductor.rematerializeLostSessions()).replaced).toBe(0);
  });
});

describe("logging in again", () => {
  test("is tried for an expired login only", async () => {
    const runtime = new UnlistedRuntime();
    const ctx = makeCtx({ attach: true, runtime });
    const logins: string[] = [];
    const probe = () =>
      probeRuntimeHealth({
        db: ctx.db,
        config: { ...DEFAULT_CONFIG, auth: { ...DEFAULT_CONFIG.auth, autoReauth: true } },
        now: ctx.clock.now(),
        runtimes: { [runtime.id]: runtime },
        health: ctx.conductor.health,
        workspaceRoot: ctx.root,
        autoReauthorize: (sessionId) => {
          logins.push(sessionId);
          return Promise.resolve(false);
        },
      });
    for (let failure = 0; failure < 4; failure++) {
      await probe();
      ctx.clock.advance(10 * 60_000);
    }
    expect(logins).toEqual([]);
    runtime.listError = new ConductorError("internal", "login expired", { reauth: true });
    await probe();
    expect(logins).toEqual([ctx.sessionId]);
  });
});

describe("a plan held by its budget", () => {
  test("is announced once, not on every look", async () => {
    const ctx = makeCtx({
      attach: true,
      config: { ...DEFAULT_CONFIG, budgets: { ...DEFAULT_CONFIG.budgets, day: { maxAttempts: 0 } } },
    });
    startPlan(ctx);
    for (let look = 0; look < 5; look++) {
      await ctx.conductor.dispatchReadySteps();
      ctx.clock.advance(1000);
    }
    const messages = ctx.db.query("SELECT 1 FROM outbox WHERE topic = 'budget.exhausted'").all();
    expect(messages).toHaveLength(1);
  });
});
