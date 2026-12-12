import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRuntime } from "#src/app/cli/setup.ts";
import { SessionAuth } from "#src/capabilities/sessions/index.ts";
import { T3CodeAdapter } from "#src/runtime/runtime/t3.ts";
import { T3CliAdapter } from "#src/runtime/t3-cli.ts";
import { type ConductorConfig, DEFAULT_CONFIG, t3Transport } from "#src/shared/config.ts";
import { asRecord } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonLogger } from "#src/shared/logging.ts";

function configWith(t3code: NonNullable<ConductorConfig["runtime"]["t3code"]>): ConductorConfig {
  return { ...DEFAULT_CONFIG, runtime: { id: "t3code", t3code } };
}

const CLI: ConductorConfig = configWith({ enabled: true, transport: "cli" });
const CLI_WITH_URL: ConductorConfig = configWith({
  enabled: true,
  transport: "cli",
  mcpUrl: "http://127.0.0.1:1/mcp",
});

const seen: { method: string; body: Record<string, unknown> }[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body: unknown = await request.json();
      const message = asRecord(body);
      if (!message) return new Response(null, { status: 400 });
      const method = typeof message["method"] === "string" ? message["method"] : "";
      seen.push({ method, body: message });
      if (message["id"] === undefined) return new Response(null, { status: 202 });
      let result: unknown = {};
      if (method === "initialize") {
        result = {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fake-t3", version: "1" },
        };
      } else if (method === "tools/list") {
        result = { tools: [{ name: "t3_thread_list", inputSchema: { type: "object" } }] };
      } else if (method === "tools/call") {
        result = {
          content: [
            { type: "text", text: JSON.stringify({ threads: [{ id: "th_live", title: "Live", status: "idle" }] }) },
          ],
          isError: false,
        };
      }
      return Response.json(
        { jsonrpc: "2.0", id: message["id"], result },
        { headers: method === "initialize" ? { "mcp-session-id": "sess-live" } : {} },
      );
    },
  });
});

afterAll(() => {
  void server.stop(true);
});

describe("the recorded transport decision", () => {
  test("the CLI is the default and an explicit cli wins over an mcpUrl", () => {
    expect(t3Transport(configWith({ enabled: true }))).toBe("cli");
    expect(t3Transport(CLI)).toBe("cli");
    expect(t3Transport(CLI_WITH_URL)).toBe("cli");
    expect(createRuntime(CLI, process.cwd())).toBeInstanceOf(T3CliAdapter);
    expect(createRuntime(CLI_WITH_URL, process.cwd())).toBeInstanceOf(T3CliAdapter);
  });

  test("an mcpUrl selects the MCP transport", () => {
    const config = configWith({ enabled: true, mcpUrl: "http://127.0.0.1:1/mcp" });
    expect(t3Transport(config)).toBe("mcp");
    expect(createRuntime(config, process.cwd())).toBeInstanceOf(T3CodeAdapter);
  });

  test("mcp without a URL is a configuration error", () => {
    const config = configWith({ enabled: true, transport: "mcp" });
    expect(t3Transport(config)).toBe("mcp");
    expect(() => createRuntime(config, process.cwd())).toThrow(/needs runtime\.t3code\.mcpUrl/);
  });
});

describe("the MCP transport is live", () => {
  test("a real HTTP round trip lists a thread through tools/call", async () => {
    const config = configWith({ enabled: true, transport: "mcp", mcpUrl: server.url.toString() });
    const runtime = createRuntime(config, process.cwd());
    expect(runtime).toBeInstanceOf(T3CodeAdapter);

    const sessions = await runtime.listSessions({ id: "ws-live", rootPath: process.cwd() });
    expect(sessions).toHaveLength(1);
    const [first] = sessions;
    expect(first?.id).toBe("th_live");
    expect(first?.title).toBe("Live");
    expect(first?.status).toBe("idle");
    expect(first?.workspaceId).toBe("ws-live");
    const methods = seen.map((entry) => entry.method);
    expect(methods).toContain("initialize");
    expect(methods).toContain("notifications/initialized");
    expect(methods).toContain("tools/list");
    expect(methods).toContain("tools/call");
  }, 30_000);
});

describe("browser reauthorization belongs to the MCP transport", () => {
  test("the CLI transport never starts the OAuth flow, even with a URL", async () => {
    let called = false;
    const auth = new SessionAuth({
      db: openDatabase(":memory:"),
      config: CLI_WITH_URL,
      now: 1_700_000_000_000,
      logger: jsonLogger("error"),
      ownerId: "owner",
      reauthOAuth: () => {
        called = true;
        throw new Error("the CLI transport must not use the browser flow");
      },
    });
    expect(await auth.autoReauthorize("session-1")).toBe(false);
    expect(called).toBe(false);
  });
});
