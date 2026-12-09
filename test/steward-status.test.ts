import { describe, expect, test } from "bun:test";
import { callTool } from "#src/app/mcp/call-tool.ts";
import { statusSnapshot } from "#src/app/status-card.ts";
import { stewardStatus } from "#src/capabilities/steward/application/status.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { isRecord } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function statusCtx(): TestCtx {
  return makeCtx({
    attach: true,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, repoGateCommand: "true" },
    },
  });
}

function createPlan(ctx: TestCtx, title: string, status = "draft") {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
  if (status !== "draft") ctx.db.query("UPDATE plans SET status = ? WHERE id = ?").run(status, plan.id);
  return plan;
}

function addDecision(ctx: TestCtx, id: string, action: string, reason: string | null, at: number): void {
  ctx.db
    .query(
      `INSERT INTO steward_decisions (id, workspace_id, campaign_id, observed_plan_id, observed_status,
         observed_finish, chosen_plan_id, action, reason, fencing_token, idempotency_key, created_at)
       VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, 1, ?, ?)`,
    )
    .run(id, ctx.workspaceId, action, reason, id, at);
}

function setState(ctx: TestCtx, paused: boolean, failures: number): void {
  ctx.db
    .query(
      `INSERT INTO steward_state (workspace_id, paused, consecutive_failures, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id) DO UPDATE SET
         paused = excluded.paused,
         consecutive_failures = excluded.consecutive_failures,
         updated_at = excluded.updated_at`,
    )
    .run(ctx.workspaceId, paused ? 1 : 0, failures, ctx.clock.now());
}

describe("the Steward status row", () => {
  test("an active plan with a draft is driving and has no next plan yet", () => {
    const ctx = statusCtx();
    const active = createPlan(ctx, "active", "active");
    createPlan(ctx, "next");
    const row = stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now());
    expect(row).not.toBeNull();
    expect(row?.state).toBe("driving");
    expect(row?.activePlanId).toBe(active.id);
    expect(row?.activeTitle).toBe("active");
    expect(row?.nextPlanId).toBeNull();
    expect(row?.draftCount).toBe(1);
    expect(row?.paused).toBe(false);
  });

  test("an empty pool is idle, not an error", () => {
    const ctx = statusCtx();
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("idle");
  });

  test("the paused flag wins over every other state", () => {
    const ctx = statusCtx();
    createPlan(ctx, "active", "active");
    setState(ctx, true, 0);
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("paused");
  });

  test("a circuit-open decision is blocked", () => {
    const ctx = statusCtx();
    setState(ctx, false, 3);
    addDecision(ctx, "d-circuit", "circuit_open", "three handoff failures", ctx.clock.now());
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("blocked");
  });

  test("a landed decision clears the previous missing fact", () => {
    const ctx = statusCtx();
    const now = ctx.clock.now();
    addDecision(ctx, "d-gap", "finish_gap", "missing: finish_merge_commit", now);
    addDecision(ctx, "d-landed", "landed", "every landed fact agrees", now + 1);
    const row = stewardStatus(ctx.db, ctx.workspaceId, now + 2);
    expect(row?.lastMissing).toBeNull();
    expect(row?.state).not.toBe("blocked");
  });

  test("a finish gap is blocked and keeps the missing fact", () => {
    const ctx = statusCtx();
    addDecision(ctx, "d-gap", "finish_gap", "missing: finish_merge_commit", ctx.clock.now());
    const row = stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now());
    expect(row?.state).toBe("blocked");
    expect(row?.lastMissing).toBe("missing: finish_merge_commit");
  });

  test("one remaining active plan clears the multiple-active state", () => {
    const ctx = statusCtx();
    const kept = createPlan(ctx, "kept", "active");
    const blocked = createPlan(ctx, "blocked", "blocked");
    addDecision(
      ctx,
      "d-multi",
      "multiple_active",
      `2 active plans in the workspace; kept ${kept.id}; blocked ${blocked.id}`,
      ctx.clock.now(),
    );
    const row = stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now());
    expect(row?.state).toBe("driving");
    expect(row?.activePlanId).toBe(kept.id);
  });

  test("two active plans are still blocked", () => {
    const ctx = statusCtx();
    createPlan(ctx, "first", "active");
    createPlan(ctx, "second", "active");
    addDecision(ctx, "d-multi", "multiple_active", "2 active plans", ctx.clock.now());
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("blocked");
  });

  test("a draft pool names the next draft", () => {
    const ctx = statusCtx();
    const next = createPlan(ctx, "next");
    const row = stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now());
    expect(row?.state).toBe("waiting");
    expect(row?.nextPlanId).toBe(next.id);
  });

  test("an awaiting approval is waiting", () => {
    const ctx = statusCtx();
    createPlan(ctx, "approval", "awaiting_approval");
    addDecision(ctx, "d-approval", "awaiting_approval", "approval requested", ctx.clock.now());
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("waiting");
  });

  test("a waiting decision is waiting", () => {
    const ctx = statusCtx();
    addDecision(ctx, "d-waiting", "waiting", "plan is blocked", ctx.clock.now());
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("waiting");
  });

  test("waiting for capacity is waiting", () => {
    const ctx = statusCtx();
    addDecision(ctx, "d-capacity", "waiting_for_capacity", "a run is still running", ctx.clock.now());
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("waiting");
  });

  test("a finish gate waiting is waiting", () => {
    const ctx = statusCtx();
    const plan = createPlan(ctx, "finish", "active");
    ctx.db
      .query("UPDATE plan_finish SET finish_status = 'waiting', updated_at = ? WHERE plan_id = ?")
      .run(ctx.clock.now(), plan.id);
    ctx.db.query("UPDATE plans SET finish_status = 'waiting' WHERE id = ?").run(plan.id);
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("waiting");
  });

  test("a blocked active step is blocked", () => {
    const ctx = statusCtx();
    const plan = createPlan(ctx, "blocked", "active");
    ctx.db.query("UPDATE steps SET status = 'blocked' WHERE plan_id = ?").run(plan.id);
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.state).toBe("blocked");
  });

  test("the last handoff, last decision and failure count are separate facts", () => {
    const ctx = statusCtx();
    const now = ctx.clock.now();
    setState(ctx, false, 2);
    addDecision(ctx, "d-handoff", "handoff", "plan activated by the Steward", now - 100);
    addDecision(ctx, "d-waiting", "waiting", "plan is blocked", now - 50);
    addDecision(ctx, "d-gap", "finish_gap", "missing: branch_deleted_at", now - 10);

    const row = stewardStatus(ctx.db, ctx.workspaceId, now);
    expect(row?.lastHandoffAt).toBe(now - 100);
    expect(row?.lastDecision?.action).toBe("finish_gap");
    expect(row?.consecutiveFailures).toBe(2);
    expect(row?.lastMissing).toBe("missing: branch_deleted_at");
  });

  test("the card, the status command and the tool return the same Steward row", async () => {
    const ctx = statusCtx();
    createPlan(ctx, "active", "active");
    createPlan(ctx, "next");

    const row = stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now());
    const card = statusSnapshot(ctx.conductor).steward;
    const status = ctx.conductor.status()["steward"];
    const tool = await callTool(ctx.conductor, "conductor_status", {});
    const toolSteward = isRecord(tool) ? tool["steward"] : null;

    expect(card).toEqual(row);
    expect(status).toEqual(row);
    expect(toolSteward).toEqual(row);
  });
});
