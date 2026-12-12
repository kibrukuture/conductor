import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { STEWARD_STALL_MS } from "#src/capabilities/steward/domain/timing.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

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

function createActive(ctx: TestCtx) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "active",
    goal: "goal",
    steps: [{ key: "s1", title: "one", description: "one", acceptance: [] }],
  });
  ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
  return plan;
}

describe("the Steward dead-man switch", () => {
  test("an active plan with no progress records one stalled decision", async () => {
    const ctx = advanceCtx();
    const plan = createActive(ctx);
    const now = ctx.clock.now();
    const old = now - STEWARD_STALL_MS - 1_000;
    ctx.db.query("UPDATE steps SET updated_at = ? WHERE plan_id = ?").run(old, plan.id);
    ctx.db
      .query(
        `INSERT INTO steward_state (workspace_id, last_progress_at, last_progress_plan_id, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(ctx.workspaceId, old, plan.id, now);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    const decisions = checkedRows(
      z.object({ action: z.string(), reason: z.string().nullable() }),
      ctx.db.query("SELECT action, reason FROM steward_decisions ORDER BY created_at, rowid").all(),
    );
    expect(decisions.filter((decision) => decision.action === "stalled")).toHaveLength(1);
    expect(decisions.find((decision) => decision.action === "stalled")?.reason ?? "").toContain(
      "no step or run change",
    );
    expect(
      checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM plans WHERE id = ?").get(plan.id))
        ?.status,
    ).toBe("active");
  });
});
