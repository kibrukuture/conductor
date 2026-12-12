import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

const STEP = {
  key: "s1",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function advanceCtx(): TestCtx {
  return makeCtx({
    attach: true,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy },
    },
  });
}

function fakePorts(): LandedPorts {
  return {
    localBranchExists: () => false,
    originBranchExists: () => false,
    isAncestor: () => true,
    findOpenPr: () => Promise.resolve(null),
    findMergedPr: () => Promise.resolve(null),
  };
}

function createPlan(ctx: TestCtx) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "draft",
    goal: "goal",
    steps: [STEP],
  });
}

function latestDecision(ctx: TestCtx): { action: string; reason: string | null } | null {
  return checkedRow(
    z.object({ action: z.string(), reason: z.string().nullable() }),
    ctx.db.query("SELECT action, reason FROM steward_decisions ORDER BY created_at DESC, rowid DESC LIMIT 1").get(),
  );
}

describe("the Steward capacity backpressure", () => {
  test("a queued or running run records waiting_for_capacity", async () => {
    const ctx = advanceCtx();
    const plan = createPlan(ctx);
    const step = checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ? LIMIT 1").get(plan.id));
    if (!step) throw new Error("no step");
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at)
         VALUES ('run-busy', ?, ?, 1, 'queued', ?, ?)`,
      )
      .run(step.id, ctx.sessionId, ctx.clock.now(), ctx.clock.now());

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(latestDecision(ctx)?.action).toBe("waiting_for_capacity");
    expect(
      checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id))
        ?.status,
    ).toBe("draft");
  });

  test("a session leased by another driver records waiting_for_capacity", async () => {
    const ctx = advanceCtx();
    const plan = createPlan(ctx);
    const now = ctx.clock.now();
    ctx.db.query("DELETE FROM leases WHERE session_id = ?").run(ctx.sessionId);
    ctx.db
      .query(
        `INSERT INTO leases (id, session_id, owner_id, acquired_at, heartbeat_at, expires_at,
           released_at, created_at, updated_at)
         VALUES ('lease-held', ?, 'other-owner', ?, ?, ?, NULL, ?, ?)`,
      )
      .run(ctx.sessionId, now, now, now + 60_000, now, now);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(latestDecision(ctx)?.action).toBe("waiting_for_capacity");
    expect(latestDecision(ctx)?.reason).toContain("lease");
    expect(
      checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id))
        ?.status,
    ).toBe("draft");
  });

  test("a busy session thread records waiting_for_capacity", async () => {
    const ctx = advanceCtx();
    const plan = createPlan(ctx);
    ctx.db.query("UPDATE sessions SET thread_busy_since = ? WHERE id = ?").run(ctx.clock.now(), ctx.sessionId);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(latestDecision(ctx)?.action).toBe("waiting_for_capacity");
    expect(
      checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id))
        ?.status,
    ).toBe("draft");
  });
});
