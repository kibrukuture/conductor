import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { textOf } from "#src/shared/core.ts";
import { decoded, fetchDouble, headersOf, jsonRecord } from "#test/helpers.ts";

interface Call {
  method: string;
  session: string | null;
}

/** A server that rejects the stale session and accepts a fresh initialize. */
function server() {
  const calls: Call[] = [];
  let issued = 0;
  const fetchImpl = fetchDouble(async (_url: string | URL | Request, init?: RequestInit) => {
    await Promise.resolve();
    const headers = headersOf(init);
    const session = headers["mcp-session-id"] ?? null;
    const body = decoded(
      jsonRecord(textOf(init?.body) || "{}"),
      z.object({ id: z.number().optional(), method: z.string() }),
    );
    calls.push({ method: body.method, session });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "initialize") {
      issued++;
      const id = issued === 1 ? "old" : "new";
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "mock", version: "1" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json", "mcp-session-id": id } },
      );
    }
    if (session === "old") return new Response("stale session", { status: 401 });
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { tools: [{ name: "t3_thread_list", inputSchema: { type: "object" } }] },
      }),
      { status: 200, headers: { "content-type": "application/json", "mcp-session-id": session ?? "new" } },
    );
  });
  return { fetchImpl, calls };
}

describe("MCP session recovery", () => {
  test("initialize never sends a session id", async () => {
    const { fetchImpl, calls } = server();
    const client = new McpHttpClient({ url: "http://mock/mcp", fetch: fetchImpl });
    await client.listTools();
    for (const call of calls.filter((c) => c.method === "initialize")) {
      expect(call.session).toBeNull();
    }
  });

  test("a stale session is re-initialized once and the call succeeds", async () => {
    const { fetchImpl, calls } = server();
    const client = new McpHttpClient({ url: "http://mock/mcp", fetch: fetchImpl });
    const tools = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["t3_thread_list"]);
    // It tried the old session, then started a new one.
    expect(calls.some((c) => c.method === "tools/list" && c.session === "old")).toBe(true);
    expect(calls.filter((c) => c.method === "initialize").length).toBe(2);
    expect(calls.some((c) => c.method === "tools/list" && c.session === "new")).toBe(true);
  });
});
