import { beforeEach, describe, expect, test } from "bun:test";
import { handleMcpMessage, type JsonRpcRequest, MCP_TOOLS } from "#src/app/mcp.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx, THREE_STEPS } from "#test/helpers.ts";

describe("mcp server", () => {
  let ctx: TestCtx;
  beforeEach(() => {
    ctx = makeCtx();
  });

  const call = (message: JsonRpcRequest) => handleMcpMessage(ctx.conductor, message);

  test("initialize returns protocol version, capabilities and server info", async () => {
    const response = await call({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    expect(response?.result).toMatchObject({
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "conductor" },
    });
  });

  test("notifications produce no response", async () => {
    expect(await call({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
  });

  test("tools/list exposes every tool with a JSON schema", async () => {
    const response = await call({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = ((response?.result ?? {}) as { tools: { name: string; inputSchema: unknown }[] }).tools;
    expect(tools.length).toBe(MCP_TOOLS.length);
    expect(tools.map((t) => t.name)).toContain("conductor_status");
    for (const tool of tools) {
      expect(tool.inputSchema).toMatchObject({ type: "object" });
    }
  });

  test("conductor_classify returns an explainable classification", async () => {
    const response = await call({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "conductor_classify", arguments: { request: "Check Sentry for new errors and fix them" } },
    });
    const result = response?.result as { content: { text: string }[]; isError: boolean };
    expect(result.isError).toBe(false);
    const classification = JSON.parse(mustExist(result.content[0], "result.content[0]").text);
    expect(classification.score).toBeGreaterThanOrEqual(30);
    expect(classification.reasons.length).toBeGreaterThan(0);
  });

  test("an unknown tool is a protocol error", async () => {
    const response = await call({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "nope", arguments: {} },
    });
    expect(response?.error?.code).toBe(-32602);
  });

  test("a destructive tool without a token asks for approval, then accepts the issued token", async () => {
    ctx.conductor.attachSession(ctx.sessionId, "tester");
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: THREE_STEPS,
    });

    const first = await call({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "conductor_plan_update", arguments: { planId: plan.id, steps: THREE_STEPS } },
    });
    const firstResult = first?.result as { content: { text: string }[]; isError: boolean };
    expect(firstResult.isError).toBe(true);
    const error = JSON.parse(mustExist(firstResult.content[0], "firstResult.content[0]").text).error;
    expect(error.code).toBe("approval_required");
    expect(error.details.approvalId).toBeTruthy();

    const approved = await ctx.conductor.decide(error.details.approvalId, "approved", "tester");
    expect(approved.token).toBeTruthy();

    const second = await call({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "conductor_plan_update",
        arguments: {
          planId: plan.id,
          title: "updated",
          steps: [
            { ...THREE_STEPS[0], title: "first updated" },
            mustExist(THREE_STEPS[1], "THREE_STEPS[1]"),
            mustExist(THREE_STEPS[2], "THREE_STEPS[2]"),
          ],
          approvalToken: approved.token,
        },
      },
    });
    const secondResult = second?.result as { content: { text: string }[]; isError: boolean };
    expect(secondResult.isError).toBe(false);
  });

  test("a blocked plan can be retired through MCP", async () => {
    ctx.conductor.attachSession(ctx.sessionId, "tester");
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps: THREE_STEPS });
    ctx.conductor.submitPlan(plan.id);
    const response = await call({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "conductor_plan_cancel", arguments: { planId: plan.id, reason: "superseded" } },
    });
    const result = (response?.result ?? {}) as { content: { text: string }[]; isError: boolean };
    expect(result.isError).toBe(false);
    expect(JSON.parse(mustExist(result.content[0], "result.content[0]").text).status).toBe("cancelled");
  });

  test("conductor_status reports queue state", async () => {
    const response = await call({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "conductor_status", arguments: {} },
    });
    const status = JSON.parse(
      mustExist(
        ((response?.result ?? {}) as { content: { text: string }[] }).content[0],
        "((response?.result ?? {}) as { content: { text: st",
      ).text,
    );
    expect(status.killed).toBe(false);
    expect(status.active_plans).toBe(0);
  });
});
