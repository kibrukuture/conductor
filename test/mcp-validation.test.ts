import { describe, expect, test } from "bun:test";
import { handleMcpMessage, validateAgainstSchema } from "#src/app/mcp.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/helpers.ts";

async function call(conductor: ReturnType<typeof makeCtx>["conductor"], name: string, args: Record<string, unknown>) {
  const response = await handleMcpMessage(conductor, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const result = (response?.result ?? {}) as { content: { text: string }[]; isError: boolean };
  return {
    isError: result.isError,
    body: result.content ? JSON.parse(mustExist(result.content[0], "result.content[0]").text) : null,
  };
}

describe("MCP argument validation", () => {
  test("the validator walks nested paths", () => {
    const schema = {
      type: "object",
      required: ["steps"],
      properties: {
        steps: { type: "array", items: { type: "object", required: ["key"], properties: { key: { type: "string" } } } },
      },
    };
    expect(validateAgainstSchema(schema, { steps: [{ key: "a" }] })).toBeNull();
    expect(validateAgainstSchema(schema, { steps: [{ key: 1 }] })).toEqual({
      path: "$.steps[0].key",
      message: "expected string",
    });
    expect(validateAgainstSchema(schema, {})).toEqual({ path: "$.steps", message: "is required" });
  });

  test("a wrong type is rejected with a path", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_plan_get", { planId: 123 });
    expect(result.isError).toBe(true);
    expect(result.body.error.code).toBe("invalid_input");
    expect(result.body.error.details.path).toContain("planId");
  });

  test("a missing required field is rejected", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_plan_get", {});
    expect(result.isError).toBe(true);
    expect(result.body.error.details.path).toContain("planId");
  });

  test("an unknown enum value is rejected", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_models_set", { role: "nope", models: ["x"] });
    expect(result.isError).toBe(true);
    expect(result.body.error.details.path).toContain("role");
  });

  test("a bad array item is rejected", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_plan_lint", { steps: ["not an object"] });
    expect(result.isError).toBe(true);
    expect(result.body.error.details.path).toContain("steps[0]");
  });

  test("invalid calls never reach the handler", async () => {
    const ctx = makeCtx({ attach: true });
    const before = {
      plans: (ctx.db.query("SELECT COUNT(*) AS n FROM plans").get() as { n: number }).n,
      tasks: (ctx.db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n,
      audit: (ctx.db.query("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n,
    };
    await call(ctx.conductor, "conductor_plan_create", { sessionId: ctx.sessionId, title: 5, goal: "g", steps: [] });
    await call(ctx.conductor, "conductor_task_create", { title: 42 });
    await call(ctx.conductor, "conductor_models_set", { role: "plan", models: "not-an-array" });
    const after = {
      plans: (ctx.db.query("SELECT COUNT(*) AS n FROM plans").get() as { n: number }).n,
      tasks: (ctx.db.query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n,
      audit: (ctx.db.query("SELECT COUNT(*) AS n FROM audit_log").get() as { n: number }).n,
    };
    expect(after).toEqual(before);
  });

  test("a valid call still works", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_status", {});
    expect(result.isError).toBe(false);
    expect(result.body.killed).toBe(false);
  });
});
