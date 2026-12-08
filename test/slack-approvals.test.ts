import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { startHttpServer } from "#src/app/http.ts";
import { getApproval } from "#src/capabilities/approvals/index.ts";
import { SlackApprovalNotifier } from "#src/runtime/notify.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

describe("slack approval notifier", () => {
  test("posts Block Kit buttons carrying the approval id", async () => {
    const calls: { url: string; body: any; auth?: string }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body)),
        auth: ((init?.headers ?? {}) as Record<string, string>).authorization,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    await new SlackApprovalNotifier({ token: "xoxb", channel: "C1", fetch: fetchImpl }).send({
      title: "plan_approval",
      body: '{"title":"p"}',
      approvalId: "ap_1",
    });
    expect(mustExist(calls[0], "calls[0]").url).toContain("chat.postMessage");
    expect(mustExist(calls[0], "calls[0]").auth ?? "").toBe("Bearer xoxb");
    expect(mustExist(calls[0], "calls[0]").body.channel).toBe("C1");
    const actions = mustExist(calls[0], "calls[0]").body.blocks.find((b: any) => b.type === "actions");
    expect(actions.elements.map((e: any) => [e.action_id, e.value])).toEqual([
      ["conductor_approve", "ap_1"],
      ["conductor_deny", "ap_1"],
    ]);
  });

  test("a Slack error body throws", async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), {
        status: 200,
      })) as unknown as typeof fetch;
    await expect(
      new SlackApprovalNotifier({ token: "t", channel: "C", fetch: fetchImpl }).send({
        title: "x",
        body: "y",
        approvalId: "z",
      }),
    ).rejects.toThrow(/channel_not_found/);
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
