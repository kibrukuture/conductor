import { beforeEach, describe, expect, test } from "bun:test";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { CliNotifier, createNotifiers, HttpNotifier, type Notifier, T3Notifier } from "#src/runtime/notify.ts";
import type { McpToolClient } from "#src/runtime/runtime.ts";
import { mustExist, textOf } from "#src/shared/core.ts";
import { fetchDouble, headersOf, jsonRecord, makeCtx, messageOf, rejectionOf, type TestCtx } from "#test/helpers.ts";

const MESSAGE = { title: "plan_approval", body: '{"title":"p"}', approvalId: "ap_1", url: "https://x/1" };

describe("notifiers", () => {
  test("cli writes one JSON line", async () => {
    const lines: string[] = [];
    await new CliNotifier((line) => lines.push(line)).send(MESSAGE);
    expect(lines.length).toBe(1);
    expect(JSON.parse(mustExist(lines[0], "lines[0]"))).toEqual({ type: "approval", ...MESSAGE });
  });

  test("http posts the payload with a bearer token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = fetchDouble(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      await Promise.resolve();
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init: init ?? {} });
      return new Response("{}", { status: 200 });
    });
    await new HttpNotifier({ url: "https://hook", token: "secret", fetch: fetchImpl }).send(MESSAGE);
    expect(mustExist(calls[0], "calls[0]").url).toBe("https://hook");
    expect(headersOf(mustExist(calls[0], "calls[0]").init)["authorization"]).toBe("Bearer secret");
    expect(jsonRecord(textOf(mustExist(calls[0], "calls[0]").init.body))).toEqual(MESSAGE);
  });

  test("http throws on a non-2xx", async () => {
    const fetchImpl = fetchDouble(async () => {
      await Promise.resolve();
      return new Response("no", { status: 500 });
    });
    const failure = await rejectionOf(new HttpNotifier({ url: "https://hook", fetch: fetchImpl }).send(MESSAGE));
    expect(messageOf(failure)).toMatch(/500/);
  });

  test("t3 sends a rendered message through t3_thread_send", async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const client: McpToolClient = {
      async callTool(name, args) {
        await Promise.resolve();
        calls.push({ name, args });
        return {};
      },
    };
    await new T3Notifier(client, "thread-1").send(MESSAGE);
    expect(mustExist(calls[0], "calls[0]").name).toBe("t3_thread_send");
    expect(mustExist(calls[0], "calls[0]").args).toMatchObject({ threadId: "thread-1", mode: "queue" });
    expect(String(mustExist(calls[0], "calls[0]").args["message"])).toContain("Approval id: ap_1");
  });

  test("createNotifiers selects by channel", () => {
    const ids = createNotifiers(
      { channels: ["cli", "http", "t3"], httpUrl: "https://hook", t3ThreadId: "th" },
      {
        mcpClient: {
          callTool: async () => {
            await Promise.resolve();
            return {};
          },
        },
      },
    ).map((n) => n.id);
    expect(ids).toEqual(["cli", "http", "t3"]);
    expect(createNotifiers({ channels: ["http"] }).length).toBe(0);
  });
});

describe("conductor approval routing", () => {
  let ctx: TestCtx;
  beforeEach(() => {
    ctx = makeCtx();
  });

  test("a pending approval is delivered to every notifier", async () => {
    const delivered: { title: string; approvalId: string }[] = [];
    const notifier: Notifier = {
      id: "recording",
      async send(message) {
        await Promise.resolve();
        delivered.push({ title: message.title, approvalId: message.approvalId });
      },
    };
    const conductor = new (await import("#src/engine/service.ts")).Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "daemon-a",
      workspaceRoot: ctx.root,
      notifiers: [notifier],
    });
    const result = conductor.requestAttachment(ctx.sessionId, "Build a REST API with auth, tests, and docs");
    await conductor.processOutbox();
    expect(delivered.length).toBe(1);
    expect(mustExist(delivered[0], "delivered[0]").approvalId).toBe(mustExist(result.approval, "result.approval").id);
    expect(mustExist(delivered[0], "delivered[0]").title).toBe("plan_approval");
  });

  test("a throwing notifier never prevents the approval row", async () => {
    const conductor = new (await import("#src/engine/service.ts")).Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "daemon-a",
      workspaceRoot: ctx.root,
      notifiers: [
        {
          id: "broken",
          async send() {
            await Promise.resolve();
            throw new Error("channel down");
          },
        },
      ],
    });
    const result = conductor.requestAttachment(ctx.sessionId, "Build a REST API with auth, tests, and docs");
    await conductor.processOutbox();
    expect(
      listApprovals(ctx.db, "pending").find((a) => a.id === mustExist(result.approval, "result.approval").id),
    ).toBeDefined();
  });
});
