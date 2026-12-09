import { describe, expect, test } from "bun:test";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { readStewardState, setStewardPaused } from "#src/capabilities/steward/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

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
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, repoGateCommand: "true" },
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

function createPlan(ctx: TestCtx, title: string) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
}

function decisions(ctx: TestCtx): string[] {
  return rowsOf<{ action: string }>(
    ctx.db.query("SELECT action FROM steward_decisions ORDER BY created_at, rowid").all(),
  ).map((row) => row.action);
}

function seedLastPlan(ctx: TestCtx, planId: string): void {
  ctx.db
    .query("INSERT INTO steward_state (workspace_id, last_plan_id, updated_at) VALUES (?, ?, ?)")
    .run(ctx.workspaceId, planId, ctx.clock.now());
}

describe("the Steward circuit breaker", () => {
  test("three refused handoffs open the circuit and emit one event", async () => {
    const ctx = advanceCtx();
    const prior = createPlan(ctx, "prior");
    ctx.db.query("UPDATE plans SET status = 'blocked', base_commit = 'base-sha' WHERE id = ?").run(prior.id);
    const draft = createPlan(ctx, "draft");

    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    }

    expect(decisions(ctx)).toContain("refused");
    expect(decisions(ctx)).toContain("circuit_open");
    expect(readStewardState(ctx.db, ctx.workspaceId)?.consecutiveFailures).toBe(3);
    expect(rowOf<{ status: string }>(ctx.db.query("SELECT status FROM plans WHERE id = ?").get(draft.id))?.status).toBe(
      "draft",
    );
    expect(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM truth_events WHERE event = 'steward.circuit_open'").get(),
      )?.n,
    ).toBe(1);

    setStewardPaused(ctx.db, ctx.workspaceId, false, ctx.clock.now());
    expect(readStewardState(ctx.db, ctx.workspaceId)?.consecutiveFailures).toBe(0);
    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(readStewardState(ctx.db, ctx.workspaceId)?.consecutiveFailures).toBe(1);
  });

  test("three finish gaps open the circuit without changing the plan", async () => {
    const ctx = advanceCtx();
    const done = createPlan(ctx, "done");
    ctx.db.query("UPDATE plans SET status = 'done', final_check_status = 'passed' WHERE id = ?").run(done.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(done.id);
    seedLastPlan(ctx, done.id);
    const draft = createPlan(ctx, "draft");

    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    }

    expect(decisions(ctx)).toContain("finish_gap");
    expect(decisions(ctx)).toContain("circuit_open");
    expect(readStewardState(ctx.db, ctx.workspaceId)?.consecutiveFailures).toBe(3);
    expect(rowOf<{ status: string }>(ctx.db.query("SELECT status FROM plans WHERE id = ?").get(done.id))?.status).toBe(
      "done",
    );
    expect(rowOf<{ status: string }>(ctx.db.query("SELECT status FROM plans WHERE id = ?").get(draft.id))?.status).toBe(
      "draft",
    );
  });
});
