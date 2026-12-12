import { describe, expect, test } from "bun:test";
import { handleMcpMessage, validateAgainstSchema } from "#src/app/mcp.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { jsonRecord, recordIn, textIn, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function failureOf(body: unknown): { code: string; path: string } {
  const error = recordIn(recordOf(body), "error");
  return { code: textIn(error, "code"), path: textIn(recordIn(error, "details"), "path") };
}

async function call(conductor: ReturnType<typeof makeCtx>["conductor"], name: string, args: Record<string, unknown>) {
  const response = await handleMcpMessage(conductor, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const result = toolResultOf(response?.result);
  return {
    isError: result.isError,
    body: result.content ? jsonRecord(mustExist(result.content[0], "result.content[0]").text) : null,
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
    expect(failureOf(result.body).code).toBe("invalid_input");
    expect(failureOf(result.body).path).toContain("planId");
  });

  test("a missing required field is rejected", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_plan_get", {});
    expect(result.isError).toBe(true);
    expect(failureOf(result.body).path).toContain("planId");
  });

  test("an unknown enum value is rejected", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_models_set", { role: "nope", models: ["x"] });
    expect(result.isError).toBe(true);
    expect(failureOf(result.body).path).toContain("role");
  });

  test("a bad array item is rejected", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_plan_lint", { steps: ["not an object"] });
    expect(result.isError).toBe(true);
    expect(failureOf(result.body).path).toContain("steps[0]");
  });

  test("invalid calls never reach the handler", async () => {
    const ctx = makeCtx({ attach: true });
    const before = {
      plans: mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM plans").get()), "row").n,
      tasks: mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM tasks").get()), "row").n,
      audit: mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM audit_log").get()), "row")
        .n,
    };
    await call(ctx.conductor, "conductor_plan_create", { sessionId: ctx.sessionId, title: 5, goal: "g", steps: [] });
    await call(ctx.conductor, "conductor_task_create", { title: 42 });
    await call(ctx.conductor, "conductor_models_set", { role: "plan", models: "not-an-array" });
    const after = {
      plans: mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM plans").get()), "row").n,
      tasks: mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM tasks").get()), "row").n,
      audit: mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM audit_log").get()), "row")
        .n,
    };
    expect(after).toEqual(before);
  });

  test("a valid call still works", async () => {
    const ctx = makeCtx();
    const result = await call(ctx.conductor, "conductor_status", {});
    expect(result.isError).toBe(false);
    expect(recordOf(result.body)["killed"]).toBe(false);
  });
});
