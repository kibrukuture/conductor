import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { Conductor } from "#src/engine/service.ts";
import { T3CliAdapter } from "#src/runtime/t3-cli.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, mustExist as mustExistRow, textOf } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { decoded, errorOf, fetchDouble, jsonRecord, makeCtx } from "#test/helpers.ts";

describe("reconnect taxonomy", () => {
  test("a dead CLI thread maps to not_found", async () => {
    const adapter = new T3CliAdapter({
      projectPath: process.cwd(),
      bin: "t3",
      runner: async () => {
        await Promise.resolve();
        return { stdout: "Thread abc is no longer available.", stderr: "", exitCode: 1 };
      },
    });
    try {
      await adapter.getSession("abc");
      expect.unreachable("expected a not_found error");
    } catch (error) {
      expect(error).toBeInstanceOf(ConductorError);
      expect(errorOf(error).code).toBe("not_found");
    }
  });

  test("an MCP tool not-found error maps to not_found", async () => {
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      await Promise.resolve();
      const body = decoded(
        jsonRecord(textOf(init?.body) || "{}"),
        z.object({ id: z.number().optional(), method: z.string().optional() }),
      );
      switch (body.method) {
        case "initialize":
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "fake", version: "1" } },
          });
        case "notifications/initialized":
          return new Response(null, { status: 202 });
        case "tools/list":
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
        case "tools/call":
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { isError: true, content: [{ type: "text", text: "thread not found" }] },
          });
        default:
          return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown method" } });
      }
    };
    const client = new McpHttpClient({ url: "http://fake/mcp", fetch: fetchDouble(fetchImpl) });
    try {
      await client.callTool("t3_thread_read", { threadId: "x" });
      expect.unreachable("expected a not_found error");
    } catch (error) {
      expect(error).toBeInstanceOf(ConductorError);
      expect(errorOf(error).code).toBe("not_found");
    }
  });

  test("rematerializeLostSessions swaps runtime_session_id in place", async () => {
    const ctx = makeCtx({ attach: true });
    const originalGet = ctx.runtime.getSession.bind(ctx.runtime);
    ctx.runtime.getSession = async (id: string) => {
      if (id === "rt-1") throw new ConductorError("not_found", "thread gone");
      return originalGet(id);
    };
    ctx.runtime.createSession = async (workspace) => {
      await Promise.resolve();
      return {
        id: "rt-new",
        runtime: "opencode",
        workspaceId: workspace.id,
        status: "busy",
      };
    };
    const conductor = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      workspaceRoot: ctx.root,
      config: {
        ...DEFAULT_CONFIG,
      },
    });
    const plan = conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "reattach",
      goal: "survive a lost thread",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);

    const result = await conductor.rematerializeLostSessions();
    expect(result.replaced).toBe(1);
    const row = mustExistRow(
      checkedRow(
        z.object({ runtime_session_id: z.string() }),
        ctx.db.query("SELECT runtime_session_id FROM sessions WHERE id = ?").get(ctx.sessionId),
      ),
      "row",
    );
    expect(row.runtime_session_id).toBe("rt-new");
    const audit = mustExistRow(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.rematerialized'").get(),
      ),
      "row",
    );
    expect(audit.n).toBe(1);
  });
});
