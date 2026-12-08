import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  decodeMcpReply,
  decodeRegistration,
  decodeServerMetadata,
  decodeT3Thread,
  decodeT3ThreadList,
  decodeToken,
  decodeToolCall,
  decodeToolList,
  decodeWebhook,
} from "#src/runtime/payloads.ts";
import { normalizeWebhook } from "#src/runtime/webhooks.ts";

const NOW = 1_700_000_000_000;

describe("payload decoders", () => {
  test("a JSON-RPC reply is decoded and malformed replies are refused", () => {
    expect(decodeMcpReply({ jsonrpc: "2.0", id: 1, result: { ok: true } })?.result).toEqual({ ok: true });
    expect(decodeMcpReply({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "no" } })?.error?.code).toBe(-1);
    expect(decodeMcpReply({ jsonrpc: "1.0", id: 1 })).toBeNull();
    expect(decodeMcpReply({ jsonrpc: "2.0", id: "1" })).toBeNull();
  });

  test("tools/list and tools/call are decoded", () => {
    const tools = decodeToolList({ tools: [{ name: "a", description: "d", inputSchema: { type: "object" } }] });
    expect(tools?.[0]?.name).toBe("a");
    expect(decodeToolList({ tools: [{ description: "no name" }] })).toBeNull();
    expect(decodeToolCall({ isError: false, content: [{ type: "text", text: "ok" }] })?.isError).toBe(false);
  });

  test("OAuth metadata is decoded before use", () => {
    const server = decodeServerMetadata({
      authorization_endpoint: "https://a/auth",
      token_endpoint: "https://a/token",
    });
    expect(server.token_endpoint).toBe("https://a/token");
    expect(() => decodeServerMetadata({ token_endpoint: "https://a/token" })).toThrow(
      "oauth.server.authorization_endpoint",
    );
  });

  test("OAuth registration and token payloads are decoded", () => {
    expect(decodeRegistration({ client_id: "c" }).client_id).toBe("c");
    expect(() => decodeRegistration({ client_secret: "s" })).toThrow("oauth.registration.client_id");
    expect(decodeToken({ access_token: "t", refresh_token: "r" }).access_token).toBe("t");
    expect(() => decodeToken({ token_type: "Bearer" })).toThrow("oauth.token.access_token");
  });

  test("T3 thread payloads are decoded in both list shapes", () => {
    expect(decodeT3Thread({ threadId: "t1", status: "running" })?.threadId).toBe("t1");
    expect(decodeT3Thread({ id: 42 })).toBeNull();
    expect(decodeT3ThreadList([{ id: "a" }, { threadId: "b" }])).toHaveLength(2);
    expect(decodeT3ThreadList({ threads: [{ id: "a" }] })).toHaveLength(1);
    expect(decodeT3ThreadList({ nope: true })).toBeNull();
  });

  test("webhooks decode per provider and malformed bodies yield nothing", () => {
    expect(decodeWebhook("slack", { type: "event_callback" })?.provider).toBe("slack");
    expect(decodeWebhook("unknown", {})).toBeNull();
    expect(normalizeWebhook("slack", new Headers(), "not json", NOW)).toEqual([]);
    expect(normalizeWebhook("slack", new Headers(), JSON.stringify({ type: "event_callback" }), NOW)).toEqual([]);
  });

  test("slack, sentry, github, linear and notion normalize to task events", () => {
    const slack = normalizeWebhook(
      "slack",
      new Headers(),
      JSON.stringify({ type: "event_callback", event: { ts: "1", channel: "C", text: "help" } }),
      NOW,
    );
    expect(slack[0]?.source).toBe("slack");

    const sentry = normalizeWebhook(
      "sentry",
      new Headers(),
      JSON.stringify({ data: { issue: { id: 7, title: "boom", metadata: { value: "TypeError" } } } }),
      NOW,
    );
    expect(sentry[0]?.payload).toMatchObject({ task: { body: "TypeError" } });

    const github = normalizeWebhook(
      "github",
      new Headers({ "x-github-event": "issues" }),
      JSON.stringify({ issue: { number: 3, title: "bug" }, repository: { full_name: "o/r" } }),
      NOW,
    );
    expect(github[0]?.payload).toMatchObject({ task: { sourceId: "o/r#3" } });

    const linear = normalizeWebhook(
      "linear",
      new Headers(),
      JSON.stringify({ data: { id: "L1", title: "issue" } }),
      NOW,
    );
    expect(linear[0]?.source).toBe("linear");

    const notion = normalizeWebhook(
      "notion",
      new Headers(),
      JSON.stringify({
        page: { id: "P1", properties: { Name: { title: [{ plain_text: "Page" }] } } },
      }),
      NOW,
    );
    expect(notion[0]?.payload).toMatchObject({ task: { title: "Page" } });
  });

  test("the boundary files contain no any type", () => {
    const files = ["src/app/mcp-http.ts", "src/runtime/oauth.ts", "src/runtime/t3-cli.ts", "src/runtime/webhooks.ts"];
    for (const file of files) {
      const text = readFileSync(join(process.cwd(), file), "utf8");
      expect(text).not.toMatch(/:\s*any\b/);
      expect(text).not.toMatch(/<any>/);
      expect(text).not.toMatch(/\bany\[\]/);
      expect(text).not.toMatch(/Record<string,\s*any>/);
      expect(text).not.toMatch(/\bas\s+any\b/);
    }
  });
});
