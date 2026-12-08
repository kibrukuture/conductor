import { describe, expect, test } from "bun:test";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

async function runPlanToDone(ctx: TestCtx): Promise<string> {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "Migrate the billing schema",
    goal: "Move invoices to the new ledger table",
    steps: [{ key: "s1", title: "write the migration", description: "d", acceptance: [] }],
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
  for (let i = 0; i < 8 && getPlan(ctx.db, plan.id)?.status !== "done"; i++) await ctx.conductor.tick();
  expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
  return plan.id;
}

describe("cross-plan memory", () => {
  test("remember then recall by a shared word", () => {
    const ctx = makeCtx();
    ctx.conductor.remember({
      workspaceId: ctx.workspaceId,
      kind: "decision",
      text: "We chose WAL mode for concurrent readers",
    });
    const hits = ctx.conductor.recall("concurrent readers", { workspaceId: ctx.workspaceId });
    expect(hits.length).toBe(1);
    expect(mustExist(hits[0], "hits[0]").kind).toBe("decision");
    expect(mustExist(hits[0], "hits[0]").snippet).toContain("[concurrent]");
  });

  test("workspaces are isolated", () => {
    const ctx = makeCtx();
    const other = mustExist(
      ctx.conductor.registerWorkspace({ name: "other", rootPath: `${ctx.root}/other` }),
      "ctx.conductor.registerWorkspace({ name:  other , r",
    );
    ctx.conductor.remember({ workspaceId: ctx.workspaceId, kind: "note", text: "shared keyword here" });
    ctx.conductor.remember({ workspaceId: other.id, kind: "note", text: "shared keyword elsewhere" });
    const mine = ctx.conductor.recall("shared keyword", { workspaceId: ctx.workspaceId });
    expect(mine.length).toBe(1);
    expect(mustExist(mine[0], "mine[0]").text).toContain("here");
    expect(mustExist(mine[0], "mine[0]").text).not.toContain("elsewhere");
  });

  test("an unrelated query returns an empty list", () => {
    const ctx = makeCtx();
    ctx.conductor.remember({ workspaceId: ctx.workspaceId, kind: "note", text: "something specific" });
    expect(ctx.conductor.recall("zzzznothing", { workspaceId: ctx.workspaceId })).toEqual([]);
    expect(ctx.conductor.recall("   ", { workspaceId: ctx.workspaceId })).toEqual([]);
  });

  test("a finished plan records exactly one outcome memory", async () => {
    const ctx = makeCtx({ attach: true });
    const planId = await runPlanToDone(ctx);
    await ctx.conductor.tick();
    await ctx.conductor.tick();
    const rows = ctx.db.query("SELECT * FROM memories WHERE kind = 'plan_outcome' AND plan_id = ?").all(planId) as {
      text: string;
    }[];
    expect(rows.length).toBe(1);
    expect(mustExist(rows[0], "rows[0]").text).toContain("Migrate the billing schema");
    expect(mustExist(rows[0], "rows[0]").text).toContain("s1:done");
    const hits = ctx.conductor.recall("invoices ledger", { workspaceId: ctx.workspaceId });
    expect(hits.some((h) => h.kind === "plan_outcome")).toBe(true);
  });

  test("the MCP tools add and search memory", async () => {
    const ctx = makeCtx();
    const add = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_memory_add",
        arguments: { sessionId: ctx.sessionId, kind: "note", text: "the docker daemon must run" },
      },
    });
    expect(((add?.result ?? {}) as { isError: boolean }).isError).toBe(false);
    const search = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "conductor_memory_search", arguments: { sessionId: ctx.sessionId, query: "docker daemon" } },
    });
    const hits = JSON.parse(
      mustExist(
        ((search?.result ?? {}) as { content: { text: string }[] }).content[0],
        "((search?.result ?? {}) as { content: { text: stri",
      ).text,
    );
    expect(hits.length).toBe(1);
  });
});
