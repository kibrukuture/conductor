import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { callTool } from "#src/app/mcp/call-tool.ts";
import { MCP_TOOLS } from "#src/app/mcp/tools.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function plan(ctx: ReturnType<typeof makeCtx>, title: string) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title,
    goal: title,
    steps: [{ key: "s", title: "s", description: "s", acceptance: [] }],
  });
}

describe("MCP surface parity", () => {
  test("the state-changing CLI operations have MCP tools", () => {
    const names = new Set(MCP_TOOLS.map((tool) => tool.name));
    for (const name of [
      "conductor_plan_pause",
      "conductor_plan_abandon",
      "conductor_doctor",
      "conductor_plan_resume",
      "conductor_plan_list",
      "conductor_plan_priority",
      "conductor_plan_delete",
      "conductor_budget_set",
      "conductor_resume",
      "conductor_tick",
      "conductor_selfcheck",
      "conductor_why",
      "conductor_session_create",
      "conductor_session_attach",
      "conductor_session_detach",
      "conductor_steward_defer",
      "conductor_steward_undefer",
      "conductor_status_card",
      "conductor_compaction_stats",
      "conductor_repair",
    ]) {
      expect(names.has(name)).toBe(true);
    }
  });

  test("plan pause, resume and list work through MCP", async () => {
    const ctx = makeCtx({ attach: true });
    const item = plan(ctx, "mcp pause");
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(item.id);
    await callTool(ctx.conductor, "conductor_plan_pause", { planId: item.id });
    expect(getPlan(ctx.db, item.id)?.status).toBe("paused");
    await callTool(ctx.conductor, "conductor_plan_resume", { planId: item.id });
    expect(getPlan(ctx.db, item.id)?.status).toBe("active");
    const listed = await callTool(ctx.conductor, "conductor_plan_list", { status: "active" });
    expect(Array.isArray(listed)).toBe(true);
  });

  test("session attach and detach work through MCP", async () => {
    const ctx = makeCtx({ attach: true });
    await callTool(ctx.conductor, "conductor_session_detach", { sessionId: ctx.sessionId });
    const detached = checkedRow(
      z.object({ detached_at: z.number().nullable() }),
      ctx.db.query("SELECT detached_at FROM sessions WHERE id = ?").get(ctx.sessionId),
    );
    expect(detached?.detached_at).not.toBeNull();
    await callTool(ctx.conductor, "conductor_session_attach", { sessionId: ctx.sessionId });
    const attached = checkedRow(
      z.object({ detached_at: z.number().nullable() }),
      ctx.db.query("SELECT detached_at FROM sessions WHERE id = ?").get(ctx.sessionId),
    );
    expect(attached?.detached_at).toBeNull();
  });

  test("steward defer and undefer work through MCP", async () => {
    const ctx = makeCtx({ attach: true });
    const item = plan(ctx, "mcp defer");
    await callTool(ctx.conductor, "conductor_steward_defer", {
      planId: item.id,
      reason: "not yet",
      workspaceId: ctx.workspaceId,
    });
    expect(ctx.db.query("SELECT plan_id FROM steward_deferrals WHERE plan_id = ?").get(item.id)).not.toBeNull();
    await callTool(ctx.conductor, "conductor_steward_undefer", {
      planId: item.id,
      workspaceId: ctx.workspaceId,
    });
    expect(ctx.db.query("SELECT plan_id FROM steward_deferrals WHERE plan_id = ?").get(item.id)).toBeNull();
  });

  test("tick, why and selfcheck are callable through MCP", async () => {
    const ctx = makeCtx({ attach: true });
    const item = plan(ctx, "mcp tick");
    const step = getPlanSteps(ctx.db, item.id)[0];
    if (!step) throw new Error("step missing");
    const tick = await callTool(ctx.conductor, "conductor_tick", {});
    expect(typeof tick).toBe("object");
    const why = await callTool(ctx.conductor, "conductor_why", { key: step.key, planId: item.id });
    expect(typeof why).toBe("object");
    const selfcheck = await callTool(ctx.conductor, "conductor_selfcheck", { fix: false });
    expect(Array.isArray(selfcheck)).toBe(true);
  });

  test("a budget change without an approval token is refused", async () => {
    const ctx = makeCtx({ attach: true });
    let refused = false;
    try {
      await callTool(ctx.conductor, "conductor_budget_set", { reason: "test" });
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
  });
});
