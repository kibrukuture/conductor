import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { McpHttpClient } from "#src/app/mcp-http.ts";
import { OAuthClient } from "#src/runtime/oauth.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";
import { decoded, errorOf, rejectionOf } from "#test/helpers.ts";

interface MockState {
  clients: Set<string>;
  codes: Map<string, { challenge: string; redirectUri: string; clientId: string }>;
  tokens: Set<string>;
  refreshTokens: Set<string>;
  toolCalls: { name: string; args: Record<string, unknown> }[];
  sessionId: string;
  tokenRequests: URLSearchParams[];
  /** Rejects the next MCP request with a 401, once. */
  rejectOnce: boolean;
  /** Makes the token endpoint refuse refresh grants. */
  revokeRefresh: boolean;
}

let server: ReturnType<typeof Bun.serve>;
let origin: string;
const state: MockState = {
  clients: new Set(),
  codes: new Map(),
  tokens: new Set(),
  refreshTokens: new Set(),
  toolCalls: [],
  sessionId: "session-123",
  tokenRequests: [],
  rejectOnce: false,
  revokeRefresh: false,
};

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/.well-known/oauth-protected-resource") {
        return json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["mcp"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          scopes_supported: ["mcp"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/register" && req.method === "POST") {
        const clientId = `client-${state.clients.size + 1}`;
        state.clients.add(clientId);
        return json({ client_id: clientId });
      }
      if (url.pathname === "/authorize") {
        const clientId = url.searchParams.get("client_id") ?? "";
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const challenge = url.searchParams.get("code_challenge") ?? "";
        const stateParam = url.searchParams.get("state") ?? "";
        if (!state.clients.has(clientId) || !challenge) return new Response("bad request", { status: 400 });
        const code = `code-${state.codes.size + 1}`;
        state.codes.set(code, { challenge, redirectUri, clientId });
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        target.searchParams.set("state", stateParam);
        return Response.redirect(target.toString(), 302);
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const params = new URLSearchParams(await req.text());
        state.tokenRequests.push(params);
        const grant = params.get("grant_type");
        if (grant === "authorization_code") {
          const entry = state.codes.get(params.get("code") ?? "");
          if (!entry) return json({ error: "invalid_grant" }, 400);
          const verifier = params.get("code_verifier") ?? "";
          const challenge = new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");
          if (challenge !== entry.challenge) return json({ error: "invalid_grant", detail: "pkce" }, 400);
          const token = `access-${state.tokens.size + 1}`;
          const refresh = `refresh-${state.refreshTokens.size + 1}`;
          state.tokens.add(token);
          state.refreshTokens.add(refresh);
          state.codes.delete(mustExist(params.get("code"), "params.get( code )"));
          return json({ access_token: token, token_type: "Bearer", refresh_token: refresh, expires_in: 3600 });
        }
        if (grant === "refresh_token") {
          if (state.revokeRefresh) return json({ error: "invalid_grant" }, 400);
          if (!state.refreshTokens.has(params.get("refresh_token") ?? "")) return json({ error: "invalid_grant" }, 400);
          const token = `access-${state.tokens.size + 1}`;
          state.tokens.add(token);
          return json({ access_token: token, token_type: "Bearer", expires_in: 3600 });
        }
        return json({ error: "unsupported_grant_type" }, 400);
      }
      if (url.pathname === "/mcp" && req.method === "POST") {
        const auth = req.headers.get("authorization");
        if (state.rejectOnce) {
          state.rejectOnce = false;
          return json({ error: "invalid_token" }, 401, {
            "www-authenticate": `Bearer error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
          });
        }
        if (!auth || !state.tokens.has(auth.replace(/^Bearer /, ""))) {
          return json({ error: "invalid_mcp_credential" }, 401, {
            "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
          });
        }
        const message = decoded(
          await req.json(),
          z.object({ id: z.number().optional(), method: z.string(), params: z.unknown().optional() }),
        );
        if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
        const headers: Record<string, string> = {};
        if (message.method === "initialize") headers["mcp-session-id"] = state.sessionId;
        if (req.headers.get("mcp-session-id") !== state.sessionId && message.method !== "initialize") {
          return json({ error: "no session" }, 400);
        }
        if (message.method === "tools/list") {
          return json(
            {
              jsonrpc: "2.0",
              id: message.id,
              result: { tools: [{ name: "t3_thread_list", inputSchema: { type: "object" } }] },
            },
            200,
            headers,
          );
        }
        if (message.method === "tools/call") {
          const params = decoded(
            message.params,
            z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()) }),
          );
          state.toolCalls.push({ name: params.name, args: params.arguments });
          return json(
            {
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: JSON.stringify({ threads: [] }) }] },
            },
            200,
            headers,
          );
        }
        if (message.method === "initialize") {
          return json(
            {
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "mock", version: "1" },
              },
            },
            200,
            headers,
          );
        }
        return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "nope" } }, 200, headers);
      }
      return new Response("not found", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  void server.stop(true);
});

function freshStorage(): string {
  return mkdtempSync(join(tmpdir(), "conductor-oauth-"));
}

describe("oauth mcp client", () => {
  test("discovers, registers, runs PKCE, stores a 0600 token file, and calls tools", async () => {
    const storageDir = freshStorage();
    const oauth = new OAuthClient(`${origin}/mcp`, {
      storageDir,
      openUrl: async (url) => {
        // Stand in for the user's browser: follow the authorize redirect to the loopback callback.
        await fetch(url);
      },
    });
    const token = await oauth.login();
    expect(token.accessToken).toBeTruthy();
    expect(token.refreshToken).toBeTruthy();

    const stored = mustExist(oauth.load(), "oauth.load()");
    expect(stored.resource).toBe(`${origin}/mcp`);
    expect(stored.registration?.clientId).toBe("client-1");
    const mode =
      statSync(join(storageDir, mustExist(readdirSync(storageDir)[0], "readdirSync(storageDir)[0]"))).mode & 0o777;
    expect(mode).toBe(0o600);

    const client = new McpHttpClient({ url: `${origin}/mcp`, oauth });
    const tools = await client.listTools();
    expect(mustExist(tools[0], "tools[0]").name).toBe("t3_thread_list");
    const result = await client.callTool("t3_thread_list", { allProjects: true });
    expect(result).toEqual({ threads: [] });
    expect(mustExist(state.toolCalls.at(-1), "state.toolCalls.at(-1)").args).toEqual({ allProjects: true });
  });

  test("refreshes an expired access token", async () => {
    const storageDir = freshStorage();
    let now = 1_000_000;
    const oauth = new OAuthClient(`${origin}/mcp`, {
      storageDir,
      now: () => now,
      openUrl: async (url) => {
        await fetch(url);
      },
    });
    const first = await oauth.login();
    now += 3_600_000 + 1; // past expiry
    const refreshed = await oauth.accessToken();
    expect(refreshed).not.toBe(first.accessToken);
    expect(mustExist(state.tokenRequests.at(-1), "state.tokenRequests.at(-1)").get("grant_type")).toBe("refresh_token");
  });

  test("a token rewritten on disk is seen without a restart", async () => {
    const storageDir = freshStorage();
    const oauth = new OAuthClient(`${origin}/mcp`, {
      storageDir,
      openUrl: async (url) => {
        await fetch(url);
      },
    });
    await oauth.login();
    const first = await oauth.accessToken();
    // Another process logs in again and overwrites the stored token.
    const stored = mustExist(oauth.load(), "oauth.load()");
    oauth.save({ ...stored, token: { accessToken: "newer-token", tokenType: "Bearer" } });
    expect(await oauth.accessToken()).toBe("newer-token");
    expect(await oauth.accessToken()).not.toBe(first);
  });

  test("a 401 triggers one forced refresh and the call succeeds", async () => {
    const storageDir = freshStorage();
    const oauth = new OAuthClient(`${origin}/mcp`, {
      storageDir,
      openUrl: async (url) => {
        await fetch(url);
      },
    });
    await oauth.login();
    const client = new McpHttpClient({ url: `${origin}/mcp`, oauth });
    state.rejectOnce = true;
    const tools = await client.listTools();
    expect(mustExist(tools[0], "tools[0]").name).toBe("t3_thread_list");
    expect(state.tokenRequests.some((p) => p.get("grant_type") === "refresh_token")).toBe(true);
  });

  test("a rejected refresh token surfaces reauth instead of looping", async () => {
    const storageDir = freshStorage();
    const oauth = new OAuthClient(`${origin}/mcp`, {
      storageDir,
      openUrl: async (url) => {
        await fetch(url);
      },
    });
    await oauth.login();
    const client = new McpHttpClient({ url: `${origin}/mcp`, oauth });
    state.rejectOnce = true;
    state.revokeRefresh = true;
    try {
      await client.listTools();
      throw new Error("should have thrown");
    } catch (error) {
      expect(decoded(errorOf(error).details, z.object({ reauth: z.boolean().optional() })).reauth).toBe(true);
    } finally {
      state.revokeRefresh = false;
    }
  });

  test("a static bearer token works without oauth", async () => {
    const client = new McpHttpClient({
      url: `${origin}/mcp`,
      bearerToken: mustExist([...state.tokens][0], "[...state.tokens][0]"),
    });
    expect(mustExist((await client.listTools())[0], "(await client.listTools())[0]").name).toBe("t3_thread_list");
  });

  test("an unauthenticated endpoint surfaces the auth challenge", async () => {
    const client = new McpHttpClient({ url: `${origin}/mcp` });
    const failure = await rejectionOf(client.initialize());
    expect(failure).toBeInstanceOf(ConductorError);
  });
});
