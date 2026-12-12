import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { asRecord, ConductorError } from "#src/shared/core.ts";
import { checkedRow, checkedRows, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function budgetConfig(maxAttempts: number) {
  return {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy },
    budgets: { day: { maxAttempts, maxConcurrent: 2 } },
  };
}

function readyPlan(ctx: ReturnType<typeof makeCtx>) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "budget",
    goal: "account attempts only when the runtime accepts",
    steps: [{ key: "one", title: "one", description: "d", acceptance: [{ kind: "command", command: "true" }] }],
  });
  ctx.conductor.submitPlan(plan.id);
  return plan;
}

function usedAttempts(ctx: ReturnType<typeof makeCtx>): number {
  const row = checkedRow(
    countRowSchema,
    ctx.db.query("SELECT COALESCE(MAX(used_attempts), 0) AS n FROM budgets WHERE scope = 'day'").get(),
  );
  return row?.n ?? 0;
}

describe("attempt accounting", () => {
  test("a runtime that refuses the send does not consume an attempt", async () => {
    const ctx = makeCtx({ attach: true, config: budgetConfig(10) });
    readyPlan(ctx);
    const original = ctx.runtime.sendPrompt.bind(ctx.runtime);
    ctx.runtime.sendPrompt = async () => {
      await Promise.resolve();
      throw new ConductorError("internal", "runtime down");
    };

    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    expect(usedAttempts(ctx)).toBe(0);
    const runs = checkedRows(
      z.object({ status: z.string(), started_at: z.number().nullable() }),
      ctx.db.query("SELECT status, started_at FROM runs").all(),
    );
    expect(runs).toHaveLength(1);
    // The prompt never reached the agent: the run is cancelled, not failed.
    expect(runs[0]?.status).toBe("cancelled");
    expect(runs[0]?.started_at).toBeNull();

    // Nobody unblocks anything: the health probe reaches the runtime again.
    ctx.runtime.sendPrompt = original;
    ctx.clock.advance(10 * 60_000);
    await ctx.conductor.probeRuntimeHealth();
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
    expect(usedAttempts(ctx)).toBe(1);
  });

  test("exhaustion is named in status, not left as a bare empty queue", async () => {
    const ctx = makeCtx({ attach: true, config: budgetConfig(0) });
    readyPlan(ctx);

    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    const status = ctx.conductor.status();
    const blocked: unknown = status["dispatch_blocked"];
    expect(asRecord(blocked)).not.toBeNull();
    const blockedRecord = asRecord(blocked);
    if (!blockedRecord) return;
    expect(blockedRecord["gate"]).toBe("budget_exhausted");
    expect(blockedRecord["stepKey"]).toBe("one");
  });
});
