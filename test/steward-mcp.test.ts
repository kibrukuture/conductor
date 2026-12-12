import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { callTool } from "#src/app/mcp/call-tool.ts";
import { listStewardDecisions, stewardStatus } from "#src/capabilities/steward/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { asRecord } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { errorOf } from "#test/checked-reads.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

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
      policy: { ...DEFAULT_CONFIG.policy },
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

function addDecision(ctx: TestCtx, id: string, action: string, at: number): void {
  ctx.db
    .query(
      `INSERT INTO steward_decisions (id, workspace_id, observed_plan_id, observed_status,
         observed_finish, chosen_plan_id, action, reason, fencing_token, idempotency_key, created_at)
       VALUES (?, ?, NULL, NULL, NULL, NULL, ?, 'because', 1, ?, ?)`,
    )
    .run(id, ctx.workspaceId, action, id, at);
}

describe("the Steward tools", () => {
  test("status returns the same row as the application", async () => {
    const ctx = statusCtx();
    createPlan(ctx, "active", "active");
    createPlan(ctx, "next");
    const row = stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now());
    expect(await callTool(ctx.conductor, "conductor_steward_status", {})).toEqual(row);
  });

  test("run returns the decision and activates the draft", async () => {
    const ctx = statusCtx();
    const draft = createPlan(ctx, "next");
    const result = await callTool(ctx.conductor, "conductor_steward_run", {});
    const advanced = asRecord(result)?.["advanced"] ?? null;
    const decision = asRecord(result)?.["decision"] ?? null;
    expect(advanced).toBe(1);
    expect(asRecord(decision)?.["action"] ?? null).toBe("handoff");
    expect(
      checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM plans WHERE id = ?").get(draft.id))
        ?.status,
    ).toBe("active");
  });

  test("history honors the limit and newest-first order", async () => {
    const ctx = statusCtx();
    const now = ctx.clock.now();
    addDecision(ctx, "d-old", "waiting", now - 100);
    addDecision(ctx, "d-middle", "pool_empty", now - 50);
    addDecision(ctx, "d-new", "handoff", now);
    const result = await callTool(ctx.conductor, "conductor_steward_history", { limit: 2 });
    expect(result).toEqual(listStewardDecisions(ctx.db, ctx.workspaceId, 2));
    expect(Array.isArray(result) ? result.map((row) => asRecord(row)?.["action"] ?? null) : []).toEqual([
      "handoff",
      "pool_empty",
    ]);
  });

  test("a history limit of zero is rejected before any query", async () => {
    const ctx = statusCtx();
    let caught: unknown;
    try {
      await callTool(ctx.conductor, "conductor_steward_history", { limit: 0 });
    } catch (error) {
      caught = error;
    }
    expect(errorOf(caught).code).toBe("invalid_input");
  });

  test("pause and resume round-trip through the shared row", async () => {
    const ctx = statusCtx();
    const paused = await callTool(ctx.conductor, "conductor_steward_pause", {});
    expect(asRecord(paused)?.["paused"] ?? null).toBe(true);
    expect(asRecord(paused)?.["state"] ?? null).toBe("paused");

    const resumed = await callTool(ctx.conductor, "conductor_steward_resume", {});
    expect(asRecord(resumed)?.["paused"] ?? null).toBe(false);
    expect(asRecord(resumed)?.["state"] ?? null).toBe("idle");
  });
});
