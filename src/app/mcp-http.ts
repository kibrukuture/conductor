import type { OAuthClient } from "#src/runtime/oauth.ts";
import { decodeMcpReply, decodeToolCall, decodeToolList, type McpReply, type McpTool } from "#src/runtime/payloads.ts";
import type { McpToolClient } from "#src/runtime/runtime.ts";
import { ConductorError } from "#src/shared/core.ts";

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function textParts(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

export interface McpHttpOptions {
  url: string;
  oauth?: OAuthClient;
  bearerToken?: string;
  fetch?: typeof fetch;
  clientName?: string;
  clientVersion?: string;
  protocolVersion?: string;
}

/**
 * MCP Streamable HTTP client. Implements the `McpToolClient` interface used by
 * the T3 Code adapter: initialize, tools/list, tools/call, session header, SSE
 * or JSON responses, and bearer auth from OAuth or a static token.
 */
export class McpHttpClient implements McpToolClient {
  readonly url: string;
  private oauth?: OAuthClient;
  private bearerToken?: string;
  private fetchImpl: typeof fetch;
  private clientName: string;
  private clientVersion: string;
  private protocolVersion: string;
  private sessionId: string | null = null;
  private nextId = 1;
  private initialized: Promise<void> | null = null;
  private tools: McpTool[] = [];

  constructor(options: McpHttpOptions) {
    this.url = options.url;
    this.oauth = options.oauth;
    this.bearerToken = options.bearerToken;
    this.fetchImpl = options.fetch ?? fetch;
    this.clientName = options.clientName ?? "conductor";
    this.clientVersion = options.clientVersion ?? "0.1.0";
    this.protocolVersion = options.protocolVersion ?? "2025-11-25";
  }

  private async authHeader(): Promise<string | null> {
    if (this.oauth) return `Bearer ${await this.oauth.accessToken()}`;
    if (this.bearerToken) return `Bearer ${this.bearerToken}`;
    return null;
  }

  private async post(
    body: unknown,
    extraHeaders: Record<string, string> = {},
    sessionId: string | null = this.sessionId,
  ): Promise<Response> {
    const auth = await this.authHeader();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
    };
    if (auth) headers.authorization = auth;
    if (sessionId) headers["mcp-session-id"] = sessionId;
    return this.fetchImpl(this.url, { method: "POST", headers, body: JSON.stringify(body) });
  }

  /** Reads either a JSON body or an SSE stream and returns the JSON-RPC reply with the matching id. */
  private async readReply(response: Response, id: number): Promise<McpReply> {
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const authChallenge = response.headers.get("www-authenticate");
      throw new ConductorError(
        response.status === 401 ? "approval_required" : "internal",
        `MCP ${this.url} failed: ${response.status}${authChallenge ? ` (${authChallenge})` : ""}`,
        { status: response.status, body: text.slice(0, 2000), ...(response.status === 401 ? { reauth: true } : {}) },
        response.status >= 500 || response.status === 429,
      );
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream") && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            const chunk = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const eventChunk = chunk
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .join("\n");
            if (eventChunk) {
              const parsed = decodeMcpReply(JSON.parse(eventChunk));
              if (parsed && parsed.id === id) return parsed;
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } finally {
        reader.releaseLock();
      }
      throw new ConductorError("internal", "MCP stream ended without a reply");
    }
    const parsed = decodeMcpReply(await response.json());
    if (!parsed) throw new ConductorError("internal", "MCP returned a malformed JSON-RPC reply");
    return parsed;
  }

  private async request(method: string, params: Record<string, unknown> = {}, retried = false): Promise<unknown> {
    const id = this.nextId++;
    // The initialize handshake never carries a session id (MCP spec): a stale
    // one is exactly what gets a long-lived client rejected with 401.
    const response = await this.post(
      { jsonrpc: "2.0", id, method, params },
      {},
      method === "initialize" ? null : this.sessionId,
    );
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    // On a 401, first assume the token was rejected early: force one refresh
    // and retry. Only when that fails do we call it a reauthorization problem.
    if (response.status === 401 && !retried) {
      const body = await response.text().catch(() => "");
      if (this.oauth) {
        try {
          await this.oauth.forceRefresh();
          return this.request(method, params, true);
        } catch {
          // The refresh token was rejected: a human has to sign in.
        }
      }
      // A stale session is the other cause: start a new one and retry once.
      if (this.sessionId && method !== "initialize") {
        this.sessionId = null;
        this.initialized = null;
        await this.initialize();
        return this.request(method, params, true);
      }
      throw new ConductorError(
        "approval_required",
        `MCP ${this.url} needs re-authorization`,
        { status: 401, reauth: true, body: body.slice(0, 500) },
        false,
      );
    }
    const reply = await this.readReply(response, id);
    if (reply.error) {
      throw new ConductorError("internal", `MCP ${method} error: ${reply.error.message}`, reply.error.data, false);
    }
    return reply.result;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return this.initialized;
    this.initialized = (async () => {
      await this.request("initialize", {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: { name: this.clientName, version: this.clientVersion },
      });
      const auth = await this.authHeader();
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      if (auth) headers.authorization = auth;
      if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
      await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      const listed = decodeToolList(await this.request("tools/list", {}));
      if (!listed) throw new ConductorError("internal", "MCP tools/list returned a malformed payload");
      this.tools = listed;
    })();
    try {
      await this.initialized;
    } catch (error) {
      this.initialized = null;
      throw error;
    }
    return this.initialized;
  }

  async listTools(): Promise<McpTool[]> {
    await this.initialize();
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.initialize();
    const reply = decodeToolCall(await this.request("tools/call", { name, arguments: args }));
    if (!reply) throw new ConductorError("internal", `MCP tool ${name} returned a malformed payload`);
    const replyText = textParts(reply.content);
    if (reply.isError) {
      const text = replyText || JSON.stringify(reply.content ?? "");
      const missing = /not.?found|no longer available|unknown thread|does not exist/i.test(text);
      throw new ConductorError(
        missing ? "not_found" : "internal",
        `MCP tool ${name} returned an error: ${text}`,
        reply.content,
      );
    }
    if (!replyText) return reply.content ?? reply;
    try {
      return JSON.parse(replyText);
    } catch {
      return replyText;
    }
  }
}
