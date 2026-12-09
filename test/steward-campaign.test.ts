import { describe, expect, test } from "bun:test";
import { getCampaign } from "#src/capabilities/campaigns/index.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import { selectNext } from "#src/capabilities/steward/application/policy.ts";
import { stewardView } from "#src/capabilities/steward/application/view.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function campaignCtx(): TestCtx {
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

function startCampaign(ctx: TestCtx, sessionId = ctx.sessionId, maxPlans = 5) {
  return ctx.conductor.startCampaign({
    workspaceId: ctx.workspaceId,
    sessionId,
    goal: "build a compiler",
    maxPlans,
  });
}

function createDraft(ctx: TestCtx, campaignId: string, title: string, sessionId = ctx.sessionId) {
  const plan = ctx.conductor.createPlan({
    sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
  ctx.db.query("UPDATE plans SET campaign_id = ? WHERE id = ?").run(campaignId, plan.id);
  return plan;
}

function requestCount(ctx: TestCtx, campaignId: string): number {
  return (
    rowOf<{ n: number }>(
      ctx.db.query("SELECT COUNT(*) AS n FROM planning_requests WHERE campaign_id = ?").get(campaignId),
    )?.n ?? 0
  );
}

function addSession(ctx: TestCtx, runtimeSessionId: string): string {
  ctx.runtime.addSession(runtimeSessionId, "ws");
  const session = ctx.conductor.ensureSession({ workspaceId: ctx.workspaceId, runtimeSessionId });
  ctx.conductor.attachSession(session.id, "tester");
  return session.id;
}

describe("the campaign and the Steward", () => {
  test("a campaign with a draft proposes nothing and the Steward admits it", async () => {
    const ctx = campaignCtx();
    const campaign = startCampaign(ctx);
    const draft = createDraft(ctx, campaign.id, "draft");

    expect(getCampaign(ctx.db, campaign.id)?.plan_count).toBe(0);
    expect(await ctx.conductor.advanceCampaigns()).toBe(0);
    expect(requestCount(ctx, campaign.id)).toBe(0);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);

    expect(getPlan(ctx.db, draft.id)?.status).toBe("active");
    expect(getCampaign(ctx.db, campaign.id)?.plan_count).toBe(1);
    expect(requestCount(ctx, campaign.id)).toBe(0);
  });

  test("an older empty campaign does not starve a newer one with a draft", async () => {
    const ctx = campaignCtx();
    const now = ctx.clock.now();
    const older = startCampaign(ctx, ctx.sessionId);
    const newerSessionId = addSession(ctx, "rt-2");
    const newer = startCampaign(ctx, newerSessionId);
    ctx.db.query("UPDATE campaigns SET started_at = ? WHERE id = ?").run(now, older.id);
    ctx.db.query("UPDATE campaigns SET started_at = ? WHERE id = ?").run(now + 1, newer.id);
    const newerDraft = createDraft(ctx, newer.id, "newer draft", newerSessionId);

    const snapshot = mustExist(stewardView(ctx.db, ctx.workspaceId, now), "view");
    expect(selectNext(ctx.db, snapshot)).toEqual({ planId: newerDraft.id });

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);
    expect(getPlan(ctx.db, newerDraft.id)?.status).toBe("active");
    expect(getCampaign(ctx.db, newer.id)?.plan_count).toBe(1);
    expect(getCampaign(ctx.db, older.id)?.plan_count).toBe(0);
  });

  test("max_plans counts admissions, so a draft cannot exhaust the campaign", async () => {
    const ctx = campaignCtx();
    const campaign = startCampaign(ctx, ctx.sessionId, 1);
    const first = createDraft(ctx, campaign.id, "first");
    expect(getCampaign(ctx.db, campaign.id)?.plan_count).toBe(0);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);
    expect(getPlan(ctx.db, first.id)?.status).toBe("active");
    expect(getCampaign(ctx.db, campaign.id)?.plan_count).toBe(1);

    ctx.db.query("UPDATE plans SET status = 'cancelled' WHERE id = ?").run(first.id);
    const second = createDraft(ctx, campaign.id, "second");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(getPlan(ctx.db, second.id)?.status).toBe("draft");
    expect(getCampaign(ctx.db, campaign.id)?.plan_count).toBe(1);
  });

  test("a campaign still proposes when it has no open plan", async () => {
    const ctx = campaignCtx();
    const campaign = startCampaign(ctx);
    const settled = createDraft(ctx, campaign.id, "settled");
    ctx.db.query("UPDATE plans SET status = 'cancelled' WHERE id = ?").run(settled.id);

    expect(await ctx.conductor.advanceCampaigns()).toBe(1);
    expect(requestCount(ctx, campaign.id)).toBe(1);
    expect(
      rowsOf<{ status: string }>(ctx.db.query("SELECT status FROM plans WHERE campaign_id = ?").all(campaign.id)),
    ).toEqual([{ status: "cancelled" }]);
  });
});
