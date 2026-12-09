import { describe, expect, test } from "bun:test";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import { readStewardState } from "#src/capabilities/steward/application/state.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { evaluatePlan } from "#src/engine/domain/plan-status.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";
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

function createPlan(ctx: TestCtx, title: string, status = "draft", createdAt?: number) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
  if (status !== "draft") ctx.db.query("UPDATE plans SET status = ? WHERE id = ?").run(status, plan.id);
  if (createdAt !== undefined) {
    ctx.db.query("UPDATE plans SET created_at = ? WHERE id = ?").run(createdAt, plan.id);
  }
  return plan;
}

function startGraphCampaign(ctx: TestCtx) {
  const campaign = ctx.conductor.startCampaign({
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    goal: "goal",
    maxPlans: 10,
  });
  ctx.db.query("UPDATE campaigns SET mode = 'graph' WHERE id = ?").run(campaign.id);
  return campaign;
}

function createCampaignPlan(
  ctx: TestCtx,
  campaignId: string,
  title: string,
  surface: string,
  status = "active",
  createdAt?: number,
) {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title,
    goal: "goal",
    steps: [STEP],
    campaignId,
    contractKey: title,
    surfaces: [surface],
  });
  if (status !== "draft") ctx.db.query("UPDATE plans SET status = ? WHERE id = ?").run(status, plan.id);
  if (createdAt !== undefined) {
    ctx.db.query("UPDATE plans SET created_at = ? WHERE id = ?").run(createdAt, plan.id);
  }
  return plan;
}

function decisions(ctx: TestCtx): string[] {
  return rowsOf<{ action: string }>(
    ctx.db.query("SELECT action FROM steward_decisions ORDER BY created_at, rowid").all(),
  ).map((row) => row.action);
}

function multipleActiveReasons(ctx: TestCtx): string[] {
  return rowsOf<{ reason: string | null }>(
    ctx.db.query("SELECT reason FROM steward_decisions WHERE action = 'multiple_active' ORDER BY created_at").all(),
  ).map((row) => row.reason ?? "");
}

function blockedPlanIds(ctx: TestCtx): string[] {
  return rowsOf<{ id: string }>(
    ctx.db.query("SELECT id FROM plans WHERE status = 'blocked' ORDER BY created_at").all(),
  ).map((row) => row.id);
}

function blockAudits(ctx: TestCtx): { entityId: string; after: unknown }[] {
  return rowsOf<{ entity_id: string; after_json: string }>(
    ctx.db.query("SELECT entity_id, after_json FROM audit_log WHERE action = 'plan.blocked' ORDER BY at").all(),
  ).map((row) => ({ entityId: row.entity_id, after: parseJson<unknown>(row.after_json, null) }));
}

describe("the Steward resolves a multiple-active anomaly", () => {
  test("two active plans keep the oldest and block the newer with a reason and owner", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const oldest = createPlan(ctx, "oldest", "active", now);
    const newer = createPlan(ctx, "newer", "active", now + 1);
    const draft = createPlan(ctx, "draft", "draft", now + 2);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, oldest.id)?.status).toBe("active");
    expect(getPlan(ctx.db, newer.id)?.status).toBe("blocked");
    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
    expect(decisions(ctx)).toEqual(["multiple_active"]);

    const reasons = multipleActiveReasons(ctx);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(oldest.id);
    expect(reasons[0]).toContain(newer.id);

    const audits = blockAudits(ctx);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.entityId).toBe(newer.id);
    expect(audits[0]?.after).toEqual({
      status: "blocked",
      owner: oldest.id,
      reason: "another active plan holds a claim or the serial slot",
    });
  });

  test("three active plans leave one active and two blocked", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const oldest = createPlan(ctx, "oldest", "active", now);
    const second = createPlan(ctx, "second", "active", now + 1);
    const third = createPlan(ctx, "third", "active", now + 2);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, oldest.id)?.status).toBe("active");
    expect(getPlan(ctx.db, second.id)?.status).toBe("blocked");
    expect(getPlan(ctx.db, third.id)?.status).toBe("blocked");
    expect(blockedPlanIds(ctx)).toEqual([second.id, third.id]);
    expect(decisions(ctx)).toEqual(["multiple_active"]);
    expect(multipleActiveReasons(ctx)[0]).toContain(second.id);
    expect(multipleActiveReasons(ctx)[0]).toContain(third.id);
  });

  test("the next tick converges without a second anomaly", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const oldest = createPlan(ctx, "oldest", "active", now);
    createPlan(ctx, "newer", "active", now + 1);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(decisions(ctx)).toEqual(["multiple_active"]);
    expect(blockAudits(ctx)).toHaveLength(1);
    expect(rowsOf(ctx.db.query("SELECT id FROM plans WHERE status = 'active'").all())).toHaveLength(1);
    expect(getPlan(ctx.db, oldest.id)?.status).toBe("active");
  });

  test("an active parent and its active child are one unit, not an anomaly", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const parent = createPlan(ctx, "parent", "active", now);
    const child = createPlan(ctx, "child", "active", now + 1);
    ctx.db.query("UPDATE plans SET parent_plan_id = ? WHERE id = ?").run(parent.id, child.id);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, parent.id)?.status).toBe("active");
    expect(getPlan(ctx.db, child.id)?.status).toBe("active");
    expect(decisions(ctx)).toEqual([]);
    expect(blockAudits(ctx)).toHaveLength(0);
  });

  test("the blocked plan stays blocked while another plan is active", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const oldest = createPlan(ctx, "oldest", "active", now);
    const newer = createPlan(ctx, "newer", "active", now + 1);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(getPlan(ctx.db, newer.id)?.status).toBe("blocked");

    expect(evaluatePlan(ctx.db, newer.id, ctx.clock.now())).toBe("blocked");
    expect(getPlan(ctx.db, newer.id)?.status).toBe("blocked");

    ctx.db.query("UPDATE plans SET status = 'cancelled' WHERE id = ?").run(oldest.id);

    expect(evaluatePlan(ctx.db, newer.id, ctx.clock.now())).toBe("active");
    expect(getPlan(ctx.db, newer.id)?.status).toBe("active");
  });

  test("a last plan that gets blocked hands the slot to the kept plan", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const oldest = createPlan(ctx, "oldest", "active", now);
    const newer = createPlan(ctx, "newer", "active", now + 1);
    ctx.db
      .query("INSERT INTO steward_state (workspace_id, last_plan_id, updated_at) VALUES (?, ?, ?)")
      .run(ctx.workspaceId, newer.id, now);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, newer.id)?.status).toBe("blocked");
    expect(getPlan(ctx.db, oldest.id)?.status).toBe("active");
    expect(readStewardState(ctx.db, ctx.workspaceId)?.lastPlanId ?? null).toBeNull();

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(decisions(ctx)).toEqual(["multiple_active"]);
    expect(getPlan(ctx.db, oldest.id)?.status).toBe("active");
  });
});

describe("the Steward allows disjoint graph actives", () => {
  test("two active plans with disjoint surfaces are not an anomaly", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const campaign = startGraphCampaign(ctx);
    const first = createCampaignPlan(ctx, campaign.id, "first", "src/a.ts", "active", now);
    const second = createCampaignPlan(ctx, campaign.id, "second", "src/b.ts", "active", now + 1);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, first.id)?.status).toBe("active");
    expect(getPlan(ctx.db, second.id)?.status).toBe("active");
    expect(decisions(ctx)).toEqual([]);
    expect(blockAudits(ctx)).toHaveLength(0);
  });

  test("a graph plan sharing a surface with an older active plan is blocked", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const campaign = startGraphCampaign(ctx);
    const first = createCampaignPlan(ctx, campaign.id, "first", "src/shared.ts", "active", now);
    const second = createCampaignPlan(ctx, campaign.id, "second", "src/shared.ts", "active", now + 1);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, first.id)?.status).toBe("active");
    expect(getPlan(ctx.db, second.id)?.status).toBe("blocked");
    expect(decisions(ctx)).toEqual(["multiple_active"]);
    expect(multipleActiveReasons(ctx)[0]).toContain(second.id);
  });

  test("a serial active plan keeps the one-active rule in a mixed workspace", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const campaign = startGraphCampaign(ctx);
    const serial = createPlan(ctx, "serial", "active", now);
    const graph = createCampaignPlan(ctx, campaign.id, "graph", "src/graph.ts", "active", now + 1);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, serial.id)?.status).toBe("active");
    expect(getPlan(ctx.db, graph.id)?.status).toBe("blocked");
    expect(decisions(ctx)).toEqual(["multiple_active"]);
  });
});

describe("an unrelated plan is not blocked", () => {
  test("a blocked plan does not stop the Steward admitting a disjoint draft", async () => {
    const ctx = advanceCtx();
    const now = ctx.clock.now();
    const campaign = startGraphCampaign(ctx);
    const blocked = createCampaignPlan(ctx, campaign.id, "blocked", "src/blocked.ts", "blocked", now);
    const draft = createCampaignPlan(ctx, campaign.id, "draft", "src/draft.ts", "draft", now + 1);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);

    expect(getPlan(ctx.db, draft.id)?.status).toBe("active");
    expect(getPlan(ctx.db, blocked.id)?.status).toBe("blocked");
  });
});
