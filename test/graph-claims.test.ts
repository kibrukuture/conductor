import { describe, expect, test } from "bun:test";
import { admitPlan } from "#src/capabilities/plans/application/graph/graph-admission.ts";
import { approvePlan, submitPlan } from "#src/capabilities/plans/application/plan-lifecycle.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { claimWorktree } from "#src/capabilities/runs/index.ts";
import { evaluatePlan } from "#src/engine/domain.ts";
import { mustExist } from "#src/shared/core.ts";
import { errorOf, makeCtx } from "#test/helpers.ts";

function makePlan(ctx: ReturnType<typeof makeCtx>, campaignId: string, key: string, surface = `src/${key}.ts`) {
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
  return mustExist(getPlan(ctx.db, planId), "row").status;
}

async function admit(ctx: ReturnType<typeof makeCtx>, campaignId: string, planId: string, surface: string) {
  return admitPlan(ctx.conductor, {
    campaignId,
    planId,
    waveId: `wave-${planId}`,
    claims: [{ surface, kind: "path" }],
    now: ctx.clock.now(),
  });
}

describe("surface claims replace the one-active gates", () => {
  test("two disjoint plans are active at the same time", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const first = makePlan(ctx, campaign.id, "a");
    const second = makePlan(ctx, campaign.id, "b");

    await admit(ctx, campaign.id, first.id, "src/a.ts");
    expect(statusOf(ctx, first.id)).toBe("active");

    const submitted = submitPlan(ctx.conductor, second.id);
    expect(submitted.approval).not.toBeNull();
    await approvePlan(ctx.conductor, second.id, "tester");

    expect(statusOf(ctx, first.id)).toBe("active");
    expect(statusOf(ctx, second.id)).toBe("active");
  });

  test("a submit on a held surface is refused and names the holder", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const holder = makePlan(ctx, campaign.id, "a", "src/shared.ts");
    const candidate = makePlan(ctx, campaign.id, "b", "src/shared.ts");
    await admit(ctx, campaign.id, holder.id, "src/shared.ts");

    let caught: unknown;
    try {
      submitPlan(ctx.conductor, candidate.id);
    } catch (error) {
      caught = error;
    }
    const error = errorOf(caught);
    expect(error.code).toBe("conflict");
    expect(error.details).toEqual({
      planId: candidate.id,
      surface: "src/shared.ts",
      holderPlanId: holder.id,
    });
    expect(statusOf(ctx, candidate.id)).toBe("draft");
  });

  test("a blocked plan does not refuse an unrelated submit", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const blocked = makePlan(ctx, campaign.id, "a", "src/blocked.ts");
    const unrelated = makePlan(ctx, campaign.id, "b", "src/unrelated.ts");
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(blocked.id);

    submitPlan(ctx.conductor, unrelated.id);
    await approvePlan(ctx.conductor, unrelated.id, "tester");

    expect(statusOf(ctx, unrelated.id)).toBe("active");
    expect(statusOf(ctx, blocked.id)).toBe("blocked");
  });

  test("a resume is refused only when a held surface overlaps", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const paused = makePlan(ctx, campaign.id, "a", "src/shared.ts");
    const disjoint = makePlan(ctx, campaign.id, "b", "src/other.ts");
    const holder = makePlan(ctx, campaign.id, "c", "src/shared.ts");

    submitPlan(ctx.conductor, paused.id);
    await approvePlan(ctx.conductor, paused.id, "tester");
    ctx.conductor.pausePlan(paused.id);
    expect(statusOf(ctx, paused.id)).toBe("paused");

    await admit(ctx, campaign.id, holder.id, "src/shared.ts");

    let caught: unknown;
    try {
      ctx.conductor.resumePlan(paused.id);
    } catch (error) {
      caught = error;
    }
    const error = errorOf(caught);
    expect(error.code).toBe("conflict");
    expect(error.details).toMatchObject({ holderPlanId: holder.id, surface: "src/shared.ts" });
    expect(statusOf(ctx, paused.id)).toBe("paused");

    submitPlan(ctx.conductor, disjoint.id);
    await approvePlan(ctx.conductor, disjoint.id, "tester");
    ctx.conductor.pausePlan(disjoint.id);
    ctx.conductor.resumePlan(disjoint.id);
    expect(statusOf(ctx, disjoint.id)).toBe("active");
    expect(statusOf(ctx, holder.id)).toBe("active");
  });
});

describe("the blocked-plan gate", () => {
  test("a blocked plan reopens when its surfaces are free", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    ctx.db.query("UPDATE campaigns SET mode = 'graph' WHERE id = ?").run(campaign.id);
    const holder = makePlan(ctx, campaign.id, "a", "src/holder.ts");
    const blocked = makePlan(ctx, campaign.id, "b", "src/blocked.ts");
    await admit(ctx, campaign.id, holder.id, "src/holder.ts");
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(blocked.id);

    expect(evaluatePlan(ctx.db, blocked.id, ctx.clock.now())).toBe("active");
    expect(statusOf(ctx, holder.id)).toBe("active");
  });

  test("a blocked plan stays blocked while an active plan holds its surface", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    ctx.db.query("UPDATE campaigns SET mode = 'graph' WHERE id = ?").run(campaign.id);
    const holder = makePlan(ctx, campaign.id, "a", "src/shared.ts");
    const blocked = makePlan(ctx, campaign.id, "b", "src/shared.ts");
    await admit(ctx, campaign.id, holder.id, "src/shared.ts");
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(blocked.id);

    expect(evaluatePlan(ctx.db, blocked.id, ctx.clock.now())).toBe("blocked");
    expect(statusOf(ctx, holder.id)).toBe("active");
  });
});

function seedRun(ctx: ReturnType<typeof makeCtx>, planId: string, runId: string): string {
  const now = ctx.clock.now();
  const stepId = `st-${runId}`;
  ctx.db
    .query(
      `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
       VALUES (?, ?, 1, ?, 'step', 'd', '[]', '[]', 'running', ?, ?)`,
    )
    .run(stepId, planId, runId, now, now);
  ctx.db
    .query(
      "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES (?, ?, ?, 1, 'running', ?, ?)",
    )
    .run(runId, stepId, ctx.sessionId, now, now);
  return runId;
}

describe("one writer per worktree", () => {
  test("two active plans still cannot share one worktree", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    const first = makePlan(ctx, campaign.id, "a", "src/a.ts");
    const second = makePlan(ctx, campaign.id, "b", "src/b.ts");
    await admit(ctx, campaign.id, first.id, "src/a.ts");
    await admit(ctx, campaign.id, second.id, "src/b.ts");
    expect(statusOf(ctx, first.id)).toBe("active");
    expect(statusOf(ctx, second.id)).toBe("active");

    const firstRun = seedRun(ctx, first.id, "r1");
    const secondRun = seedRun(ctx, second.id, "r2");
    const path = `${ctx.root}/.conductor/worktrees/shared`;

    expect(claimWorktree(ctx.db, firstRun, path, "base", ctx.clock.now())).toBe(true);
    expect(claimWorktree(ctx.db, secondRun, path, "base", ctx.clock.now())).toBe(false);

    let caught: unknown;
    try {
      ctx.db.query("UPDATE runs SET worktree_path = ? WHERE id = ?").run(path, secondRun);
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("UNIQUE");
    expect(statusOf(ctx, first.id)).toBe("active");
    expect(statusOf(ctx, second.id)).toBe("active");
  });
});
