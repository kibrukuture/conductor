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
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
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

function seedLastPlan(ctx: TestCtx, planId: string): void {
  ctx.db
    .query("INSERT INTO steward_state (workspace_id, last_plan_id, updated_at) VALUES (?, ?, ?)")
    .run(ctx.workspaceId, planId, ctx.clock.now());
}

function decisions(ctx: TestCtx): string[] {
  return checkedRows(
    z.object({ action: z.string() }),
    ctx.db.query("SELECT action FROM steward_decisions ORDER BY created_at, rowid").all(),
  ).map((row) => row.action);
}

describe("the Steward handoff", () => {
  test("one landed active plan hands off exactly one of three drafts", async () => {
    const ctx = advanceCtx();
    const activePlan = createPlan(ctx, "active");
    landPlan(ctx, activePlan.id);
    seedLastPlan(ctx, activePlan.id);
    const drafts = ["first", "second", "third"].map((title) => createPlan(ctx, title));

    const advanced = await advanceStewardState(ctx.conductor, fakePorts());

    expect(advanced).toBe(1);
    expect(getPlan(ctx.db, activePlan.id)?.status).toBe("done");
    const activeRows = checkedRows(idRowSchema, ctx.db.query("SELECT id FROM plans WHERE status = 'active'").all());
    expect(activeRows.map((row) => row.id)).toEqual([mustExist(drafts[0], "first draft").id]);
    for (const draft of drafts.slice(1)) expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");

    const state = readStewardState(ctx.db, ctx.workspaceId);
    expect(state?.lastPlanId).toBe(mustExist(drafts[0], "first draft").id);
    expect(decisions(ctx)).toContain("landed");
    expect(decisions(ctx)).toContain("handoff");
    expect(
      mustExist(
        checkedRow(
          countRowSchema,
          ctx.db.query("SELECT COUNT(*) AS n FROM truth_events WHERE event = 'steward.handoff'").get(),
        ),
        "row",
      ).n,
    ).toBe(1);
  });

  test("an unrelated blocked plan does not stall the pool", async () => {
    const ctx = advanceCtx();
    const blocked = createPlan(ctx, "blocked");
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(blocked.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);
    expect(getPlan(ctx.db, blocked.id)?.status).toBe("blocked");
    expect(getPlan(ctx.db, draft.id)?.status).toBe("active");
    expect(decisions(ctx)).toContain("handoff");
    expect(decisions(ctx)).not.toContain("waiting");
  });

  test("an unrelated paused plan does not stall the pool", async () => {
    const ctx = advanceCtx();
    const paused = createPlan(ctx, "paused");
    ctx.db.query("UPDATE plans SET status = 'paused' WHERE id = ?").run(paused.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);
    expect(getPlan(ctx.db, paused.id)?.status).toBe("paused");
    expect(getPlan(ctx.db, draft.id)?.status).toBe("active");
    expect(decisions(ctx)).toContain("handoff");
  });

  test("a handed-off blocked plan waits without handing off", async () => {
    const ctx = advanceCtx();
    const blocked = createPlan(ctx, "blocked");
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(blocked.id);
    seedLastPlan(ctx, blocked.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
    expect(decisions(ctx)).toContain("waiting");
  });

  test("a done plan without a merge records a finish gap and does not hand off", async () => {
    const ctx = advanceCtx();
    const done = createPlan(ctx, "done");
    ctx.db.query("UPDATE plans SET status = 'done', final_check_status = 'passed' WHERE id = ?").run(done.id);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(done.id);
    seedLastPlan(ctx, done.id);
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);
    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
    expect(decisions(ctx)).toContain("finish_gap");
  });
});
