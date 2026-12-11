import { describe, expect, test } from "bun:test";
import {
  FakeRuntime,
  GenericHttpAdapter,
  type McpToolClient,
  OpenCodeAdapter,
  T3CodeAdapter,
} from "#src/runtime/runtime.ts";
import { ConductorError, mustExist, textOf } from "#src/shared/core.ts";
import { errorOf, fetchDouble, rejectionOf } from "#test/helpers.ts";

function sseResponse(events: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${event}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("fake runtime", () => {
  test("scripts turns and emits normalized events", async () => {
    const runtime = new FakeRuntime();
    runtime.addSession("s1", "ws");
    runtime.scriptSession("s1", [{ outcome: "fail", payload: { error: "boom" } }, { outcome: "ok" }]);
    const handle = await runtime.sendPrompt("s1", "hello", { idempotencyKey: "run-1" });
    expect(handle.idempotencyKey).toBe("run-1");
    const first = await runtime.poll();
    expect(mustExist(first[0], "first[0]").type).toBe("run_failed");
    await runtime.sendPrompt("s1", "again", { idempotencyKey: "run-2" });
    const second = await runtime.poll();
    expect(mustExist(second[0], "second[0]").type).toBe("turn_completed");
  });
});

describe("opencode adapter", () => {
  test("maps documented routes and normalizes sessions", async () => {
    const calls: { url: string; method: string; body?: string | undefined }[] = [];
    const urlOf = (input: string | URL | Request): string =>
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const mockFetch = fetchDouble(async (input: string | URL | Request, init?: RequestInit) => {
      await Promise.resolve();
      const url = urlOf(input);
      calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      if (url.endsWith("/api/session")) {
        return new Response(JSON.stringify([{ id: "ses_1", title: "one", status: "active" }]), { status: 200 });
      }
      if (url.includes("/prompt")) return new Response(JSON.stringify({ id: "msg_1" }), { status: 200 });
      if (url.includes("/permission/")) return new Response("{}", { status: 200 });
      if (url.includes("/api/event")) return sseResponse(['{"id":"ev_1","type":"session.idle"}']);
      return new Response("{}", { status: 200 });
    });

    const adapter = new OpenCodeAdapter({ baseUrl: "http://localhost:1/", token: "t", fetch: mockFetch });
    const sessions = await adapter.listSessions({ id: "ws", rootPath: "/tmp" });
    expect(mustExist(sessions[0], "sessions[0]").id).toBe("ses_1");
    expect(mustExist(sessions[0], "sessions[0]").status).toBe("busy");
    expect(mustExist(sessions[0], "sessions[0]").workspaceId).toBe("ws");

    const handle = await adapter.sendPrompt("ses_1", "hi", { idempotencyKey: "run-1" });
    expect(handle.runtimeRunId).toBe("msg_1");
    expect(
      mustExist(
        calls.find((c) => c.url.includes("/prompt")),
        "calls.find((c) => c.url.includes( /prompt ))",
      ).method,
    ).toBe("POST");

    await adapter.replyPermission("ses_1", "per_1", "once");
    expect(calls.some((c) => c.url.endsWith("/permission/per_1/reply"))).toBe(true);

    const events: string[] = [];
    for await (const event of adapter.subscribeEvents()) events.push(event.type);
    expect(events).toEqual(["session.idle"]);
  });

  test("switchModel keeps the #variant suffix OpenCode uses", async () => {
    const bodies: string[] = [];
    const mockFetch = fetchDouble(async (_input: string | URL | Request, init?: RequestInit) => {
      await Promise.resolve();
      bodies.push(textOf(init?.body));
      return new Response("{}", { status: 200 });
    });
    const adapter = new OpenCodeAdapter({ baseUrl: "http://localhost:1", token: "t", fetch: mockFetch });
    await adapter.switchModel("ses_1", { model: "openai/gpt-6.1-sol", variant: "high" });
    expect(JSON.parse(mustExist(bodies[0], "bodies[0]"))).toEqual({ model: "openai/gpt-6.1-sol#high" });
  });

  test("a 500 is a retryable conductor error", async () => {
    const mockFetch = fetchDouble(async () => {
      await Promise.resolve();
      return new Response("nope", { status: 500 });
    });
    const adapter = new OpenCodeAdapter({ baseUrl: "http://localhost:1", token: "t", fetch: mockFetch });
    try {
      await adapter.listSessions({ id: "ws", rootPath: "/tmp" });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConductorError);
      expect(errorOf(error).isRetryable).toBe(true);
    }
  });
});

describe("t3code adapter", () => {
  function mockClient(handler: (name: string, args: Record<string, unknown>) => unknown): {
    client: McpToolClient;
    calls: { name: string; args: Record<string, unknown> }[];
  } {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    return {
      calls,
      client: {
        async callTool(name, args) {
          await Promise.resolve();
          calls.push({ name, args });
          return handler(name, args);
        },
      },
    };
  }

  test("lists threads and normalizes status", async () => {
    const { client, calls } = mockClient(() => ({
      threads: [
        { threadId: "th_1", title: "one", status: "running" },
        { threadId: "th_2", title: "two", status: "completed" },
      ],
    }));
    const adapter = new T3CodeAdapter(client, { projectId: "proj" });
    const sessions = await adapter.listSessions({ id: "ws", rootPath: "/tmp" });
    expect(sessions.map((s) => s.status)).toEqual(["busy", "idle"]);
    expect(mustExist(calls[0], "calls[0]").args).toEqual({ projectId: "proj" });
  });

  test("launches a new thread and sends to an existing one", async () => {
    const { client, calls } = mockClient((name) =>
      name === "t3_thread_launch" ? { threadId: "th_new", runId: "run_1" } : { threadId: "th_old", runId: "run_2" },
    );
    const adapter = new T3CodeAdapter(client, { projectId: "proj" });
    const launched = await adapter.sendPrompt("", "start", { idempotencyKey: "k1" });
    expect(launched.sessionId).toBe("th_new");
    expect(mustExist(calls[0], "calls[0]").name).toBe("t3_thread_launch");
    expect(mustExist(calls[0], "calls[0]").args).toMatchObject({
      projectId: "proj",
      message: "start",
      clientRequestId: "k1",
    });

    const sent = await adapter.sendPrompt("th_old", "next", { idempotencyKey: "k2" });
    expect(sent.runtimeRunId).toBe("run_2");
    expect(mustExist(calls[1], "calls[1]").name).toBe("t3_thread_read"); // baseline before sending
    expect(mustExist(calls[2], "calls[2]").name).toBe("t3_thread_read"); // marker check before sending
    expect(mustExist(calls[3], "calls[3]").name).toBe("t3_thread_send");
    expect(mustExist(calls[3], "calls[3]").args).toMatchObject({ threadId: "th_old", mode: "auto" });
  });

  test("interrupt and question replies use documented tools", async () => {
    const { client, calls } = mockClient(() => ({}));
    const adapter = new T3CodeAdapter(client);
    await adapter.interrupt("th_1", "user asked");
    expect(calls[0]).toEqual({ name: "t3_thread_interrupt", args: { threadId: "th_1", reason: "user asked" } });
    await adapter.replyPermission("th_1", "req_1", "once", { answer: "yes" });
    expect(calls[1]).toEqual({
      name: "t3_pending_request",
      args: { action: "respond", threadId: "th_1", requestId: "req_1", answers: { answer: "yes" } },
    });
    const failure = await rejectionOf(adapter.replyPermission("th_1", "req_1", "reject"));
    expect(failure).toBeInstanceOf(ConductorError);
  });

  test("a completion waits for the assistant reply instead of emitting a generic summary", async () => {
    let stateReads = 0;
    let messageReads = 0;
    const { client } = mockClient((name, args) => {
      if (name === "t3_thread_send") return { threadId: "th_1", runId: "run_new" };
      if (name === "t3_thread_read") {
        if (args["view"] === "messages" && args["limit"] === 20) return { items: [] };
        if (args["view"] === "messages") {
          messageReads++;
          return messageReads < 3
            ? { items: [] }
            : { items: [{ type: "assistant_message", runId: "run_new", text: '```json\n{"title":"x"}\n```' }] };
        }
        stateReads++;
        if (stateReads === 1) return { thread: { threadId: "th_1", status: "idle", latestRunId: "run_old" } };
        return {
          thread: { threadId: "th_1", status: "completed", latestRunId: "run_new" },
          recentRuns: [{ runId: "run_new", status: "completed" }],
        };
      }
      return {};
    });
    const adapter = new T3CodeAdapter(client);
    await adapter.sendPrompt("th_1", "work", { idempotencyKey: "k1" });
    expect(await adapter.poll()).toEqual([]);
    expect(await adapter.poll()).toEqual([]);
    const events = await adapter.poll();
    expect(mustExist(events[0], "events[0]").payload["summary"]).toContain("```json");
  });

  test("a streaming assistant message is not accepted before it completes", async () => {
    let stateReads = 0;
    let messageReads = 0;
    const { client } = mockClient((name, args) => {
      if (name === "t3_thread_send") return { threadId: "th_1", runId: "run_new" };
      if (name === "t3_thread_read") {
        if (args["view"] === "messages" && args["limit"] === 20) return { items: [] };
        if (args["view"] === "messages") {
          messageReads++;
          if (messageReads === 1) {
            return {
              items: [{ type: "assistant_message", runId: "run_new", status: "streaming", text: '```json\n{"ti' }],
            };
          }
          return {
            items: [{ type: "assistant_message", runId: "run_new", status: "completed", text: "```json\n{}\n```" }],
          };
        }
        stateReads++;
        if (stateReads === 1) return { thread: { threadId: "th_1", status: "idle", latestRunId: "run_old" } };
        return {
          thread: { threadId: "th_1", status: "completed", latestRunId: "run_new" },
          recentRuns: [{ runId: "run_new", status: "completed" }],
        };
      }
      return {};
    });
    const adapter = new T3CodeAdapter(client);
    await adapter.sendPrompt("th_1", "work", { idempotencyKey: "k1" });
    expect(await adapter.poll()).toEqual([]); // partial text ignored
    const events = await adapter.poll();
    expect(mustExist(events[0], "events[0]").payload["summary"]).toBe("```json\n{}\n```");
  });

  test("after three misses it falls back to the last assistant message", async () => {
    let stateReads = 0;
    const { client } = mockClient((name, args) => {
      if (name === "t3_thread_send") return { threadId: "th_1", runId: "run_new" };
      if (name === "t3_thread_read") {
        if (args["view"] === "messages") {
          return { items: [{ type: "assistant_message", runId: "run_other", text: "fallback text" }] };
        }
        stateReads++;
        if (stateReads === 1) return { thread: { threadId: "th_1", status: "idle", latestRunId: "run_old" } };
        return {
          thread: { threadId: "th_1", status: "completed", latestRunId: "run_new" },
          recentRuns: [{ runId: "run_new", status: "completed" }],
        };
      }
      return {};
    });
    const adapter = new T3CodeAdapter(client);
    await adapter.sendPrompt("th_1", "work", { idempotencyKey: "k1" });
    expect(await adapter.poll()).toEqual([]);
    expect(await adapter.poll()).toEqual([]);
    const events = await adapter.poll();
    expect(mustExist(events[0], "events[0]").payload["summary"]).toBe("fallback text");
  });

  test("a stale completed state before the new run is not mistaken for our completion", async () => {
    const states: { status: string; runId: string; runStatus: string }[] = [
      { status: "completed", runId: "run_old", runStatus: "completed" }, // baseline
      { status: "completed", runId: "run_old", runStatus: "completed" }, // still stale
      { status: "running", runId: "run_new", runStatus: "running" },
      { status: "completed", runId: "run_new", runStatus: "completed" },
    ];
    const { client } = mockClient((name, args) => {
      if (name === "t3_thread_send") return { threadId: "th_1", runId: "run_new" };
      if (args["view"] === "messages")
        return { items: [{ type: "assistant_message", runId: "run_new", text: "done" }] };
      const next = mustExist(states.shift(), "states.shift()");
      return {
        thread: { threadId: "th_1", status: next.status, latestRunId: next.runId, pendingRequestCount: 0 },
        recentRuns: [{ runId: next.runId, status: next.runStatus }],
      };
    });
    const adapter = new T3CodeAdapter(client);
    await adapter.sendPrompt("th_1", "work", { idempotencyKey: "k1" });
    expect(await adapter.poll()).toEqual([]); // stale completed ignored
    expect(await adapter.poll()).toEqual([]); // running
    const events = await adapter.poll();
    expect(mustExist(events[0], "events[0]").type).toBe("turn_completed");
  });

  test("a tracked run from the database is polled even without process memory", async () => {
    const { client, calls } = mockClient((name) => {
      if (name === "t3_thread_read") {
        return {
          thread: { threadId: "th_1", status: "completed", latestRunId: "run_t3" },
          recentRuns: [{ runId: "run_t3", status: "completed" }],
          items: [{ type: "assistant_message", runId: "run_t3", status: "completed", text: "finished" }],
        };
      }
      return {};
    });
    const adapter = new T3CodeAdapter(client);
    const events = await adapter.poll([{ sessionId: "th_1", runId: "run-row-1", runtimeRunId: "run_t3" }]);
    expect(mustExist(events[0], "events[0]").type).toBe("turn_completed");
    expect(mustExist(events[0], "events[0]").payload["idempotencyKey"]).toBe("run-row-1");
    expect(mustExist(events[0], "events[0]").payload["summary"]).toBe("finished");
    expect(mustExist(calls[0], "calls[0]").name).toBe("t3_thread_read");
  });

  test("switchModel sends the variant through t3_thread_configure", async () => {
    const { client, calls } = mockClient(() => ({}));
    const adapter = new T3CodeAdapter(client);
    await adapter.switchModel("th_1", { model: "subq/subq-savant-1.4", variant: "high", provider: "opencode" });
    expect(calls[0]).toEqual({
      name: "t3_thread_configure",
      args: {
        threadId: "th_1",
        modelSelection: { provider: "opencode", model: "subq/subq-savant-1.4", options: { variant: "high" } },
      },
    });
  });

  test("a prompt is refused while the thread is busy, unless queueing is explicit", async () => {
    const { client, calls } = mockClient((name) => {
      if (name === "t3_thread_read") return { thread: { threadId: "th_1", status: "running", latestRunId: "run_1" } };
      return { threadId: "th_1" };
    });
    const adapter = new T3CodeAdapter(client);
    const refusal = await rejectionOf(adapter.sendPrompt("th_1", "next", { idempotencyKey: "k1" }));
    expect(refusal).toMatchObject({ code: "conflict" });
    expect(calls.some((c) => c.name === "t3_thread_send")).toBe(false);

    const queuing = new T3CodeAdapter(client, { sendMode: "queue" });
    await queuing.sendPrompt("th_1", "next", { idempotencyKey: "k2" });
    expect(calls.some((c) => c.name === "t3_thread_send")).toBe(true);
  });

  test("a thread that cannot be read now never ends its run", async () => {
    const { client } = mockClient((name) => {
      if (name === "t3_thread_launch") return { threadId: "th_1" };
      throw new Error("connection reset");
    });
    const adapter = new T3CodeAdapter(client);
    await adapter.sendPrompt("", "work", { idempotencyKey: "k1" });
    for (let poll = 0; poll < 5; poll++) expect(await adapter.poll()).toEqual([]);
  });

  test("a gone thread is reported as missing, so it is replaced; an unknown tool is not", async () => {
    const gone = new T3CodeAdapter(
      mockClient(() => {
        throw new Error("thread not found");
      }).client,
    );
    expect(await rejectionOf(gone.getSession("th_1"))).toMatchObject({ code: "not_found" });
    const broken = new T3CodeAdapter(
      mockClient(() => {
        throw new Error("Tool t3_thread_read not found");
      }).client,
    );
    expect(await rejectionOf(broken.getSession("th_1"))).not.toMatchObject({ code: "not_found" });
  });

  test("a gone thread becomes run_failed after three polls instead of hanging", async () => {
    const { client } = mockClient((name) => {
      if (name === "t3_thread_launch") return { threadId: "th_gone" };
      throw new Error("thread not found");
    });
    const adapter = new T3CodeAdapter(client);
    await adapter.sendPrompt("", "work", { idempotencyKey: "k1" });
    expect(await adapter.poll()).toEqual([]);
    expect(await adapter.poll()).toEqual([]);
    const events = await adapter.poll();
    expect(mustExist(events[0], "events[0]").type).toBe("run_failed");
    expect(String(mustExist(events[0], "events[0]").payload["error"])).toContain("unreadable");
    expect(await adapter.poll()).toEqual([]);
  });

  test("polls a launched thread to completion exactly once", async () => {
    let stateReads = 0;
    const { client } = mockClient((name, args) => {
      if (name === "t3_thread_launch") return { threadId: "th_1" };
      if (args["view"] === "messages") return { items: [{ type: "assistant_message", runId: "run_1", text: "done" }] };
      stateReads++;
      return {
        thread: { threadId: "th_1", status: stateReads === 1 ? "running" : "completed", pendingRequestCount: 0 },
        recentRuns: [{ runId: "run_1", status: stateReads === 1 ? "running" : "completed" }],
      };
    });
    const adapter = new T3CodeAdapter(client);
    await adapter.sendPrompt("", "work", { idempotencyKey: "k1" });
    expect(await adapter.poll()).toEqual([]);
    const events = await adapter.poll();
    expect(mustExist(events[0], "events[0]").type).toBe("turn_completed");
    expect(mustExist(events[0], "events[0]").payload["idempotencyKey"]).toBe("k1");
    expect(await adapter.poll()).toEqual([]);
  });
});
describe("generic http adapter", () => {
  test("implements the stub contract", async () => {
    const mockFetch = fetchDouble(async (input: string | URL | Request) => {
      await Promise.resolve();
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/sessions"))
        return new Response(JSON.stringify([{ id: "g1", status: "idle" }]), { status: 200 });
      if (url.includes("/prompt")) return new Response(JSON.stringify({ id: "grun" }), { status: 200 });
      return new Response("{}", { status: 200 });
    });
    const adapter = new GenericHttpAdapter({ baseUrl: "http://localhost:2", fetch: mockFetch });
    const sessions = await adapter.listSessions({ id: "ws", rootPath: "/tmp" });
    expect(mustExist(sessions[0], "sessions[0]").runtime).toBe("generic-http");
    const handle = await adapter.sendPrompt("g1", "hi", { idempotencyKey: "run" });
    expect(handle.runtimeRunId).toBe("grun");
  });
});
