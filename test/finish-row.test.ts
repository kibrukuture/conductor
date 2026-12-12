import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  recordFinishDetails,
  recordFinishMerge,
  recordFinishWaiting,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { recordFinishNoChange, setPlanFinishStatus } from "#src/engine/domain.ts";
import { type StatusPlan, statusPlan } from "#src/engine/status-model.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

const STEP = {
  key: "s1",
  title: "first",
  description: "do the work",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

const PAGE = readFileSync(join(process.cwd(), "src/app/status-card.html"), "utf8");

function createPlan(ctx: TestCtx): string {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "finish row",
    goal: "render the finish",
    steps: [STEP],
  }).id;
}

function viewOf(ctx: TestCtx, planId: string): StatusPlan {
  return mustExist(statusPlan(ctx.db, planId), "plan view");
}

function utcTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 16)} UTC`;
}

describe("the finish row", () => {
  test("none says after the final check", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    expect(viewOf(ctx, planId).finishDetail).toBe("after the final check");
    expect(viewOf(ctx, planId).finishDetail).not.toMatch(/^\d+\s*\/\s*\d+/);
  });

  test("a plan blocked by a step names that step and is not started", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    const step = mustExist(getPlanSteps(ctx.db, planId)[0], "step");
    ctx.db
      .query("UPDATE steps SET status = 'blocked', dispatch_blocked_json = ? WHERE id = ?")
      .run(JSON.stringify({ gate: "thread_busy", detail: "runtime busy" }), step.id);
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(planId);
    expect(viewOf(ctx, planId).finishDetail).toBe("not started: blocked on s1 (thread_busy: runtime busy)");
  });

  test("pending says opening the PR, waiting names the PR, gate start and retry", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    const now = ctx.clock.now();
    expect(setPlanFinishStatus(ctx.db, planId, "pending", now)).toBe(true);
    expect(viewOf(ctx, planId).finishDetail).toBe("opening the PR");

    recordFinishWaiting(ctx.db, planId, { number: 7, url: "https://example/7", headSha: "head-7" }, now, {
      status: "pending",
      runUrl: "https://ci/7",
      startedAt: now - 60_000,
    });
    recordFinishDetails(ctx.db, planId, { nextRetryAt: now + 30_000 }, now);
    expect(setPlanFinishStatus(ctx.db, planId, "waiting", now)).toBe(true);
    const waiting = viewOf(ctx, planId);
    expect(waiting.finishDetail).toBe(`PR #7, gate pending since ${utcTime(now - 60_000)}`);
    expect(waiting.finishNextRetryAt).toBe(now + 30_000);
  });

  test("merged names the commit and the deleted branch", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    const now = ctx.clock.now();
    expect(setPlanFinishStatus(ctx.db, planId, "pending", now)).toBe(true);
    expect(setPlanFinishStatus(ctx.db, planId, "waiting", now)).toBe(true);
    expect(setPlanFinishStatus(ctx.db, planId, "merged", now)).toBe(true);
    recordFinishMerge(
      ctx.db,
      planId,
      { number: 7, url: "https://example/7", headSha: "head-7" },
      "1234abcd5678efgh",
      now,
    );
    expect(viewOf(ctx, planId).finishDetail).toBe("merged 1234abcd, branch deleted");
    expect(viewOf(ctx, planId).finishDetail).not.toMatch(/^\d+\s*\/\s*\d+/);
  });

  test("a no-change finish says there was nothing to land", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    const now = ctx.clock.now();
    expect(setPlanFinishStatus(ctx.db, planId, "pending", now)).toBe(true);
    expect(setPlanFinishStatus(ctx.db, planId, "merged", now)).toBe(true);
    recordFinishNoChange(ctx.db, planId, "1234abcd5678efgh", now);
    expect(viewOf(ctx, planId).finishDetail).toBe("no change to land, branch deleted");
  });

  test("failed names the check and the owner", () => {
    const ctx = makeCtx({ attach: true });
    const planId = createPlan(ctx);
    const now = ctx.clock.now();
    expect(setPlanFinishStatus(ctx.db, planId, "pending", now)).toBe(true);
    expect(
      setPlanFinishStatus(ctx.db, planId, "failed", now, {
        check: "gate: failure",
        owner: "ops",
        reason: "gate exited 1",
      }),
    ).toBe(true);
    expect(viewOf(ctx, planId).finishDetail).toBe("failed at gate: failure, ops must fix");
  });

  test("the card renders the stage rail and the finish detail for a stable plan key", () => {
    expect(PAGE).toContain('aria-label="Finish stages"');
    expect(PAGE).toContain("STAGE_LABEL");
    expect(PAGE).toContain("stageDuration(stage)");
    expect(PAGE).toContain("plan().finishDetail");
    expect(PAGE).toContain("data-plan-id");
    const stepsAt = PAGE.indexOf("each=${() => plan().steps ?? []}");
    const railAt = PAGE.indexOf('aria-label="Finish stages"');
    expect(stepsAt).toBeGreaterThan(0);
    expect(railAt).toBeGreaterThan(0);
  });
});
