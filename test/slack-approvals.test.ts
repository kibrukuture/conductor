import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { startHttpServer } from "#src/app/http.ts";
import { getApproval } from "#src/capabilities/approvals/index.ts";
import { SlackApprovalNotifier } from "#src/runtime/notify.ts";
import { mustExist, textOf } from "#src/shared/core.ts";
import {
  decoded,
  fetchDouble,
  headersOf,
  jsonRecord,
  makeCtx,
  messageOf,
  rejectionOf,
  type TestCtx,
} from "#test/helpers.ts";

describe("slack approval notifier", () => {
  test("posts Block Kit buttons carrying the approval id", async () => {
    const calls: { url: string; body: Record<string, unknown>; auth?: string | undefined }[] = [];
    const fetchImpl = fetchDouble(async (url: string | URL | Request, init?: RequestInit) => {
      await Promise.resolve();
      const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
      calls.push({
        url: target,
        body: jsonRecord(textOf(init?.body)),
        auth: headersOf(init)["authorization"],
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    await new SlackApprovalNotifier({ token: "xoxb", channel: "C1", fetch: fetchImpl }).send({
      title: "plan_approval",
      body: '{"title":"p"}',
      approvalId: "ap_1",
    });
    expect(mustExist(calls[0], "calls[0]").url).toContain("chat.postMessage");
    expect(mustExist(calls[0], "calls[0]").auth ?? "").toBe("Bearer xoxb");
    const message = decoded(
      mustExist(calls[0], "calls[0]").body,
      z.object({
        channel: z.string(),
        blocks: z.array(
          z.object({
            type: z.string(),
            elements: z.array(z.object({ action_id: z.string(), value: z.string() })).optional(),
          }),
        ),
      }),
    );
    expect(message.channel).toBe("C1");
    const actions = mustExist(
      message.blocks.find((block) => block.type === "actions"),
      "actions",
    );
    expect((actions.elements ?? []).map((element) => [element.action_id, element.value])).toEqual([
      ["conductor_approve", "ap_1"],
      ["conductor_deny", "ap_1"],
    ]);
  });

  test("a Slack error body throws", async () => {
    const fetchImpl = fetchDouble(async () => {
      await Promise.resolve();
      return new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), {
        status: 200,
      });
    });
    const failure = await rejectionOf(
      new SlackApprovalNotifier({ token: "t", channel: "C", fetch: fetchImpl }).send({
        title: "x",
        body: "y",
        approvalId: "z",
      }),
    );
    expect(messageOf(failure)).toMatch(/channel_not_found/);
  });
});

describe("slack interactive endpoint", () => {
  let ctx: TestCtx;
  let server: ReturnType<typeof startHttpServer>;
  let base: string;
  const secret = "slack-signing";

  beforeAll(() => {
    ctx = makeCtx();
    server = startHttpServer(ctx.conductor, {
      token: "api",
      port: 0,
      webhookSecrets: { slack: secret },
      slackInteractive: true,
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    void server.stop(true);
  });

  const timestamp = () => String(Math.floor(ctx.clock.now() / 1000));
  const sign = (body: string, ts: string) =>
    `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;

  async function post(payload: unknown, options: { ts?: string; signature?: string } = {}) {
    const ts = options.ts ?? timestamp();
    const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    return fetch(`${base}/webhooks/slack/interactive`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": ts,
        "x-slack-signature": options.signature ?? sign(body, ts),
      },
      body,
    });
  }

  async function pendingApproval(): Promise<string> {
    await Promise.resolve();
    const result = ctx.conductor.requestAttachment(ctx.sessionId, "Build a REST API with auth, tests, and docs");
    return mustExist(result.approval, "result.approval").id;
  }

  test("a signed approve button approves the approval", async () => {
    const approvalId = await pendingApproval();
    const response = await post({
      user: { username: "kibru" },
      actions: [{ action_id: "conductor_approve", value: approvalId }],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    const approval = mustExist(getApproval(ctx.db, approvalId), "getApproval(ctx.db, approvalId)");
    expect(approval.status).toBe("approved");
    expect(approval.decided_by).toBe("kibru");
    expect(approval.reason).toBe("slack");
  });

  test("a signed deny button denies it", async () => {
    const approvalId = await pendingApproval();
    await post({ user: { username: "kibru" }, actions: [{ action_id: "conductor_deny", value: approvalId }] });
    expect(mustExist(getApproval(ctx.db, approvalId), "getApproval(ctx.db, approvalId)").status).toBe("denied");
  });

  test("a bad signature is a 401 and changes nothing", async () => {
    const approvalId = await pendingApproval();
    const response = await post(
      { user: { username: "evil" }, actions: [{ action_id: "conductor_approve", value: approvalId }] },
      { signature: `v0=${"0".repeat(64)}` },
    );
    expect(response.status).toBe(401);
    expect(mustExist(getApproval(ctx.db, approvalId), "getApproval(ctx.db, approvalId)").status).toBe("pending");
  });

  test("a stale timestamp is a 401", async () => {
    const approvalId = await pendingApproval();
    const old = String(Math.floor(ctx.clock.now() / 1000) - 3600);
    const body = `payload=${encodeURIComponent(JSON.stringify({ actions: [{ action_id: "conductor_approve", value: approvalId }] }))}`;
    const response = await fetch(`${base}/webhooks/slack/interactive`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": old,
        "x-slack-signature": sign(body, old),
      },
      body,
    });
    expect(response.status).toBe(401);
    expect(mustExist(getApproval(ctx.db, approvalId), "getApproval(ctx.db, approvalId)").status).toBe("pending");
  });

  test("an unknown approval id is reported without throwing", async () => {
    const response = await post({
      user: { username: "kibru" },
      actions: [{ action_id: "conductor_approve", value: "nope" }],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
  });
});
