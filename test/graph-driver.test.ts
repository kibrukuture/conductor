import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGraph, reserveClaims } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { advancePlanGraph } from "#src/capabilities/plans/application/graph-driver.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { DEFAULT_CONFIG } from "#src/shared/config-defaults.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

// The file covers the four driver guarantees: the ready frontier admits within
// the quota and plan budget, a merge releases the claim and admits the
// successor, a finish gap keeps its claim, and a restart on the same database
// neither duplicates an admission nor loses a draft.

const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function configWithConcurrency(maxConcurrent: number): ConductorConfig {
  return {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, repoGateCommand: "true" },
    budgets: { ...DEFAULT_CONFIG.budgets, workspace: { maxConcurrent } },
  };
}

function startGraphCampaign(ctx: ReturnType<typeof makeCtx>, maxPlans = 10) {
  const campaign = ctx.conductor.startCampaign({
    workspaceId: ctx.workspaceId,
    sessionId: ctx.sessionId,
    goal: "g",
    maxPlans,
  });
  ctx.db.query("UPDATE campaigns SET mode = 'graph' WHERE id = ?").run(campaign.id);
  return campaign;
}

function addPlan(ctx: ReturnType<typeof makeCtx>, campaignId: string, key: string, surface = `src/${key}.ts`) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: key,
    goal: key,
    steps: [
      {
        key: "s1",
        title: "s1",
        description: "s1",
        acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
      },
    ],
    campaignId,
    contractKey: key,
    surfaces: [surface],
  });
}

function statusOf(ctx: ReturnType<typeof makeCtx>, planId: string): string {
  return mustExist(rowOf<{ status: string }>(ctx.db.query("SELECT status FROM plans WHERE id = ?").get(planId)), "row")
    .status;
}

describe("advancePlanGraph", () => {
  test("admits no more than the workspace quota", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(1) });
    const campaign = startGraphCampaign(ctx);
    const first = addPlan(ctx, campaign.id, "a");
    const second = addPlan(ctx, campaign.id, "b");

    const results = await advancePlanGraph(ctx.conductor);
    expect(results.length).toBe(1);
    expect(results[0]?.admittedPlanIds).toEqual([first.id]);
    expect(statusOf(ctx, first.id)).toBe("active");
    expect(statusOf(ctx, second.id)).toBe("draft");
    const claims = mustExist(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = ? AND released_at IS NULL").get(first.id),
      ),
      "row",
    );
    expect(claims.n).toBe(1);
  });

  test("admits no more than the remaining plan budget", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(5) });
    const campaign = startGraphCampaign(ctx, 1);
    const first = addPlan(ctx, campaign.id, "a");
    const second = addPlan(ctx, campaign.id, "b");

    const results = await advancePlanGraph(ctx.conductor);
    expect(results[0]?.admittedPlanIds).toEqual([first.id]);
    expect(statusOf(ctx, second.id)).toBe("draft");
  });

  test("admits nothing when the quota is zero", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(0) });
    const campaign = startGraphCampaign(ctx);
    const plan = addPlan(ctx, campaign.id, "a");

    const results = await advancePlanGraph(ctx.conductor);
    expect(results).toEqual([]);
    expect(statusOf(ctx, plan.id)).toBe("draft");
  });

  test("holds a join until both predecessors are merged", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(5) });
    const campaign = startGraphCampaign(ctx);
    const left = addPlan(ctx, campaign.id, "a");
    const right = addPlan(ctx, campaign.id, "b");
    const join = addPlan(ctx, campaign.id, "c");
    createGraph(ctx.db, {
      campaignId: campaign.id,
      edges: [
        { fromPlanId: join.id, toPlanId: left.id, kind: "depends_on" },
        { fromPlanId: join.id, toPlanId: right.id, kind: "depends_on" },
      ],
      now: ctx.clock.now(),
    });

    const advanceAfterMerge = async (planId: string) => {
      appendTruthEvent(ctx.db, {
        stepId: null,
        runId: null,
        event: "plan.merged",
        payload: { planId },
        now: ctx.clock.now(),
      });
      ctx.db.query("UPDATE plans SET status = 'done' WHERE id = ?").run(planId);
      return advancePlanGraph(ctx.conductor);
    };

    // The serial one-active gate still caps a workspace to one active plan
    // until the gate-removal plan lands; the join is held either way.
    const first = await advancePlanGraph(ctx.conductor);
    expect(first[0]?.admittedPlanIds).toEqual([left.id]);
    expect(statusOf(ctx, join.id)).toBe("draft");
    expect(statusOf(ctx, right.id)).toBe("draft");

    const second = await advanceAfterMerge(left.id);
    expect(second[0]?.admittedPlanIds).toEqual([right.id]);
    expect(statusOf(ctx, join.id)).toBe("draft");

    const third = await advanceAfterMerge(right.id);
    expect(third[0]?.admittedPlanIds).toEqual([join.id]);
    expect(statusOf(ctx, join.id)).toBe("active");
  });

  test("admits one of two drafts that share a surface and defers the other", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(5) });
    const campaign = startGraphCampaign(ctx);
    const first = addPlan(ctx, campaign.id, "a", "src/shared.ts");
    const second = addPlan(ctx, campaign.id, "b", "src/shared.ts");

    const results = await advancePlanGraph(ctx.conductor);

    expect(results[0]?.admittedPlanIds).toEqual([first.id]);
    expect(results[0]?.deferrals).toEqual([{ planId: second.id, reason: "conflict" }]);
    expect(statusOf(ctx, first.id)).toBe("active");
    expect(statusOf(ctx, second.id)).toBe("draft");
  });

  test("leaves a serial campaign alone", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(5) });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const plan = addPlan(ctx, campaign.id, "a");

    const results = await advancePlanGraph(ctx.conductor);
    expect(results).toEqual([]);
    expect(statusOf(ctx, plan.id)).toBe("draft");
  });
});

describe("the tick", () => {
  test("admits the frontier before dispatch and reports the count", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(2) });
    const campaign = startGraphCampaign(ctx);
    const plan = addPlan(ctx, campaign.id, "a");

    const result = await ctx.conductor.tick();

    expect(result.admittedPlans).toBe(1);
    expect(statusOf(ctx, plan.id)).toBe("active");
  });
});

function markMerged(ctx: ReturnType<typeof makeCtx>, planId: string): void {
  appendTruthEvent(ctx.db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    payload: { planId },
    now: ctx.clock.now(),
  });
}

function activeClaimCount(ctx: ReturnType<typeof makeCtx>, planId: string): number {
  return mustExist(
    rowOf<{ n: number }>(
      ctx.db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = ? AND released_at IS NULL").get(planId),
    ),
    "row",
  ).n;
}

describe("release on merge", () => {
  test("a merge releases the claim and admits the successor in the same tick", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(5) });
    const campaign = startGraphCampaign(ctx);
    const first = addPlan(ctx, campaign.id, "a", "src/shared.ts");
    const second = addPlan(ctx, campaign.id, "b", "src/shared.ts");
    createGraph(ctx.db, {
      campaignId: campaign.id,
      edges: [{ fromPlanId: second.id, toPlanId: first.id, kind: "depends_on" }],
      now: ctx.clock.now(),
    });

    await advancePlanGraph(ctx.conductor);
    expect(statusOf(ctx, first.id)).toBe("active");
    expect(activeClaimCount(ctx, first.id)).toBe(1);
    expect(statusOf(ctx, second.id)).toBe("draft");

    markMerged(ctx, first.id);
    ctx.db.query("UPDATE plans SET status = 'done' WHERE id = ?").run(first.id);
    const result = await advancePlanGraph(ctx.conductor);

    expect(result[0]?.admittedPlanIds).toEqual([second.id]);
    expect(statusOf(ctx, second.id)).toBe("active");
    expect(activeClaimCount(ctx, first.id)).toBe(0);
  });

  test("a finish gap keeps its claim and holds a plan on the same surface", async () => {
    const ctx = makeCtx({ attach: true, config: configWithConcurrency(5) });
    const campaign = startGraphCampaign(ctx);
    const first = addPlan(ctx, campaign.id, "a", "src/shared.ts");
    const second = addPlan(ctx, campaign.id, "b", "src/shared.ts");

    await advancePlanGraph(ctx.conductor);
    expect(statusOf(ctx, first.id)).toBe("active");

    ctx.db.query("UPDATE plans SET status = 'done' WHERE id = ?").run(first.id);
    const result = await advancePlanGraph(ctx.conductor);

    expect(result).toEqual([]);
    expect(statusOf(ctx, second.id)).toBe("draft");
    expect(activeClaimCount(ctx, first.id)).toBe(1);
  });
});

function admissionCount(ctx: ReturnType<typeof makeCtx>, planId: string): number {
  return mustExist(
    rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM plan_admissions WHERE plan_id = ?").get(planId)),
    "row",
  ).n;
}

function activationCount(ctx: ReturnType<typeof makeCtx>, planId: string): number {
  return mustExist(
    rowOf<{ n: number }>(
      ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.activated' AND entity_id = ?").get(planId),
    ),
    "row",
  ).n;
}

describe("restart", () => {
  test("a second host does not duplicate the admission and keeps the drafts", async () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-driver-"));
    createdRoots.push(root);
    const dbPath = join(root, "conductor.db");
    const ctx = makeCtx({ attach: true, root, dbPath, config: configWithConcurrency(5) });
    const campaign = startGraphCampaign(ctx);
    const first = addPlan(ctx, campaign.id, "a");
    const second = addPlan(ctx, campaign.id, "b");

    await advancePlanGraph(ctx.conductor);
    expect(statusOf(ctx, first.id)).toBe("active");

    const restarted = makeCtx({ attach: true, root, dbPath, config: configWithConcurrency(5) });
    const replay = await advancePlanGraph(restarted.conductor);
    expect(replay.flatMap((advance) => advance.admittedPlanIds)).toEqual([]);
    expect(statusOf(restarted, first.id)).toBe("active");
    expect(statusOf(restarted, second.id)).toBe("draft");
    expect(admissionCount(restarted, first.id)).toBe(1);
    expect(activationCount(restarted, first.id)).toBe(1);
    expect(activeClaimCount(restarted, first.id)).toBe(1);

    markMerged(restarted, first.id);
    restarted.db.query("UPDATE plans SET status = 'done' WHERE id = ?").run(first.id);
    const afterMerge = await advancePlanGraph(restarted.conductor);
    expect(afterMerge.flatMap((advance) => advance.admittedPlanIds)).toEqual([second.id]);
    expect(statusOf(restarted, second.id)).toBe("active");
  });

  test("a claim reserved by a dead attempt is reused, not duplicated", async () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-driver-"));
    createdRoots.push(root);
    const dbPath = join(root, "conductor.db");
    const ctx = makeCtx({ attach: true, root, dbPath, config: configWithConcurrency(5) });
    const campaign = startGraphCampaign(ctx);
    const plan = addPlan(ctx, campaign.id, "a");

    // The previous attempt reserved the surface and died before activating.
    reserveClaims(ctx.db, {
      campaignId: campaign.id,
      planId: plan.id,
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: ctx.clock.now(),
    });
    expect(activeClaimCount(ctx, plan.id)).toBe(1);

    const restarted = makeCtx({ attach: true, root, dbPath, config: configWithConcurrency(5) });
    const advance = await advancePlanGraph(restarted.conductor);
    expect(advance.flatMap((result) => result.admittedPlanIds)).toEqual([plan.id]);
    expect(statusOf(restarted, plan.id)).toBe("active");
    expect(activeClaimCount(restarted, plan.id)).toBe(1);
    expect(admissionCount(restarted, plan.id)).toBe(1);
    expect(activationCount(restarted, plan.id)).toBe(1);
    const campaignRow = mustExist(
      rowOf<{ plan_count: number }>(
        restarted.db.query("SELECT plan_count FROM campaigns WHERE id = ?").get(campaign.id),
      ),
      "row",
    );
    expect(campaignRow.plan_count).toBe(1);
  });
});
