import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  ensurePlanFinish,
  movePlanFinishStatus,
  recordFinishMerge,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import { readStewardState } from "#src/capabilities/steward/application/state.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { checkedRows } from "#src/shared/schema.ts";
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

function createPlan(ctx: TestCtx, title: string) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
}

function landPlan(ctx: TestCtx, planId: string): void {
  ctx.db
    .query("UPDATE plans SET status = 'done', final_check_status = 'passed', base_commit = 'base-sha' WHERE id = ?")
    .run(planId);
  ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(planId);
  ensurePlanFinish(ctx.db, planId, ctx.clock.now());
  movePlanFinishStatus(ctx.db, planId, "pending", ctx.clock.now());
  recordFinishMerge(
    ctx.db,
    planId,
    { number: 7, url: "https://example.test/pr/7", headSha: "head-sha" },
    "merge-sha",
    ctx.clock.now(),
  );
  movePlanFinishStatus(ctx.db, planId, "merged", ctx.clock.now());
  appendTruthEvent(ctx.db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: "head-sha",
    payload: {
      planId,
      branch: `conductor/${planId}`,
      head: "head-sha",
      mergeCommit: "merge-sha",
      base: "master",
      pr: 7,
      url: "https://example.test/pr/7",
    },
    now: ctx.clock.now(),
  });
}

function decisions(ctx: TestCtx): string[] {
  return checkedRows(
    z.object({ action: z.string() }),
    ctx.db.query("SELECT action FROM steward_decisions ORDER BY created_at, rowid").all(),
  ).map((row) => row.action);
}

describe("the Steward bootstrap", () => {
  test("a done merged plan with no lastPlanId records landed and hands off past an unrelated blocked plan", async () => {
    const ctx = advanceCtx();
    const done = createPlan(ctx, "done");
    landPlan(ctx, done.id);
    const blocked = createPlan(ctx, "blocked");
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(blocked.id);
    const draft = createPlan(ctx, "draft");

    expect(readStewardState(ctx.db, ctx.workspaceId)?.lastPlanId ?? null).toBeNull();

    const advanced = await advanceStewardState(ctx.conductor, fakePorts());

    expect(advanced).toBe(1);
    expect(getPlan(ctx.db, blocked.id)?.status).toBe("blocked");
    expect(getPlan(ctx.db, draft.id)?.status).toBe("active");
    expect(readStewardState(ctx.db, ctx.workspaceId)?.lastPlanId).toBe(draft.id);
    expect(decisions(ctx)).toContain("landed");
    expect(decisions(ctx)).toContain("handoff");
    expect(decisions(ctx)).not.toContain("waiting");
  });

  test("a done plan with no merge records a finish gap and does not hand off", async () => {
    const ctx = advanceCtx();
    const done = createPlan(ctx, "done");
    ctx.db.query("UPDATE plans SET status = 'done', final_check_status = 'passed' WHERE id = ?").run(done.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(done.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
    expect(decisions(ctx)).toContain("finish_gap");
    expect(decisions(ctx)).not.toContain("landed");
    expect(decisions(ctx)).not.toContain("handoff");
  });

  test("a done plan with no base records finish_gap and is not handed off", async () => {
    const ctx = advanceCtx();
    const done = createPlan(ctx, "done");
    landPlan(ctx, done.id);
    ctx.db.query("UPDATE plans SET base_commit = NULL WHERE id = ?").run(done.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
    expect(decisions(ctx)).toContain("finish_gap");
    expect(
      checkedRows(
        z.object({ reason: z.string().nullable() }),
        ctx.db.query("SELECT reason FROM steward_decisions WHERE action = 'finish_gap'").all(),
      )[0]?.reason,
    ).toContain("base_commit");
    expect(decisions(ctx)).not.toContain("landed");
    expect(decisions(ctx)).not.toContain("handoff");
  });

  test("a done lastPlanId with an unrelated blocked plan lands and hands off", async () => {
    const ctx = advanceCtx();
    const done = createPlan(ctx, "done");
    landPlan(ctx, done.id);
    ctx.db
      .query("INSERT INTO steward_state (workspace_id, last_plan_id, updated_at) VALUES (?, ?, ?)")
      .run(ctx.workspaceId, done.id, ctx.clock.now());
    const blocked = createPlan(ctx, "blocked");
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(blocked.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);

    expect(getPlan(ctx.db, draft.id)?.status).toBe("active");
    expect(decisions(ctx)).toContain("landed");
    expect(decisions(ctx)).toContain("handoff");
    expect(decisions(ctx)).not.toContain("waiting");
  });

  test("an active plan with no Steward handoff is not claimed", async () => {
    const ctx = advanceCtx();
    const active = createPlan(ctx, "active");
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(active.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, active.id)?.status).toBe("active");
    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
    expect(readStewardState(ctx.db, ctx.workspaceId)?.lastPlanId ?? null).toBeNull();
    expect(decisions(ctx)).not.toContain("handoff");
    expect(decisions(ctx)).not.toContain("landed");
  });

  test("a cancelled plan with a merge event seeds the handoff and is abandoned", async () => {
    const ctx = advanceCtx();
    const cancelled = createPlan(ctx, "cancelled");
    ctx.db.query("UPDATE plans SET status = 'cancelled' WHERE id = ?").run(cancelled.id);
    appendTruthEvent(ctx.db, {
      stepId: null,
      runId: null,
      event: "plan.merged",
      commitSha: "head-sha",
      payload: {
        planId: cancelled.id,
        branch: `conductor/${cancelled.id}`,
        head: "head-sha",
        mergeCommit: "merge-sha",
        base: "master",
        pr: 7,
        url: "https://example.test/pr/7",
      },
      now: ctx.clock.now(),
    });
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);

    expect(getPlan(ctx.db, draft.id)?.status).toBe("active");
    expect(decisions(ctx)).toContain("abandoned");
    expect(decisions(ctx)).toContain("handoff");
  });

  test("a plan that already landed is not re-seeded on the next tick", async () => {
    const ctx = advanceCtx();
    const done = createPlan(ctx, "done");
    landPlan(ctx, done.id);
    let probes = 0;
    const ports: LandedPorts = {
      ...fakePorts(),
      isAncestor: () => {
        probes += 1;
        return true;
      },
    };

    expect(await advanceStewardState(ctx.conductor, ports)).toBe(0);
    expect(decisions(ctx)).toContain("landed");
    expect(readStewardState(ctx.db, ctx.workspaceId)?.lastPlanId ?? null).toBeNull();
    const probesAfterLanding = probes;
    expect(probesAfterLanding).toBeGreaterThan(0);

    await advanceStewardState(ctx.conductor, ports);

    expect(probes).toBe(probesAfterLanding);
    expect(readStewardState(ctx.db, ctx.workspaceId)?.lastPlanId ?? null).toBeNull();
  });
});
