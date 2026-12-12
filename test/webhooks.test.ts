import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { startHttpServer } from "#src/app/http.ts";
import { listTasks } from "#src/engine/domain.ts";
import { constantTimeEquals, extractChallenge, normalizeWebhook, verifySignature } from "#src/runtime/webhooks.ts";
import { mustExist } from "#src/shared/core.ts";
import { jsonObject } from "#test/checked-reads.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

const headers = (init: Record<string, string> = {}) => new Headers(init);

describe("signature verification", () => {
  const secret = "topsecret";
  const body = '{"hello":"world"}';
  const digest = createHmac("sha256", secret).update(body).digest("hex");

  test("accepts the sha256= form", () => {
    expect(verifySignature(secret, body, `sha256=${digest}`)).toBe(true);
  });

  test("accepts the v0= form and a bare digest", () => {
    expect(verifySignature(secret, body, `v0=${digest}`)).toBe(true);
    expect(verifySignature(secret, body, digest)).toBe(true);
  });

  test("a malformed signature header is rejected without throwing", () => {
    expect(verifySignature(secret, body, "sha256=nothex")).toBe(false);
    expect(verifySignature(secret, body, "sha256=")).toBe(false);
    expect(verifySignature(secret, body, "v0=zzzz")).toBe(false);
  });

  test("rejects a wrong secret, a tampered body and an empty header", () => {
    expect(verifySignature("other", body, `sha256=${digest}`)).toBe(false);
    expect(verifySignature(secret, `${body} `, `sha256=${digest}`)).toBe(false);
    expect(verifySignature(secret, body, null)).toBe(false);
    expect(verifySignature(secret, body, "sha256=nothex")).toBe(false);
  });

  test("constant time compare", () => {
    expect(constantTimeEquals("abc", "abc")).toBe(true);
    expect(constantTimeEquals("abc", "abd")).toBe(false);
    expect(constantTimeEquals(undefined, "abc")).toBe(false);
  });
});

describe("webhook normalization", () => {
  const now = 1_700_000_000_000;

  test("linear", () => {
    const events = normalizeWebhook(
      "linear",
      headers(),
      JSON.stringify({
        action: "update",
        data: {
          id: "i1",
          identifier: "ABC-1",
          title: "Fix",
          description: "body",
          url: "https://l/1",
          updatedAt: "t1",
          priority: 2,
        },
      }),
      now,
    );
    expect(events.length).toBe(1);
    expect(mustExist(events[0], "events[0]").payload.task.title).toBe("ABC-1: Fix");
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("linear:issue:i1:t1");
    expect(mustExist(events[0], "events[0]").payload.task.priority).toBe(2);
  });

  test("sentry", () => {
    const events = normalizeWebhook(
      "sentry",
      headers(),
      JSON.stringify({
        data: { issue: { id: "s1", title: "TypeError", culprit: "src/a.ts", permalink: "u", firstSeen: "t1" } },
      }),
      now,
    );
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("sentry:issue:s1:t1");
    expect(mustExist(events[0], "events[0]").payload.task.body).toContain("src/a.ts");
  });

  test("slack event_callback and url_verification", () => {
    const events = normalizeWebhook(
      "slack",
      headers(),
      JSON.stringify({ type: "event_callback", event: { text: "please fix", ts: "123.4", channel: "C1" } }),
      now,
    );
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("slack:C1:123.4");
    expect(extractChallenge(JSON.stringify({ type: "url_verification", challenge: "abc" }))).toBe("abc");
    expect(
      normalizeWebhook("slack", headers(), JSON.stringify({ type: "url_verification", challenge: "abc" }), now),
    ).toEqual([]);
  });

  test("github issue and pull request", () => {
    const issue = normalizeWebhook(
      "github",
      headers({ "x-github-event": "issues" }),
      JSON.stringify({
        repository: { full_name: "o/r" },
        issue: { number: 7, title: "bug", body: "b", html_url: "u", updated_at: "t" },
      }),
      now,
    );
    expect(mustExist(issue[0], "issue[0]").payload.task.dedupeKey).toBe("github:o/r:issue:7:t");
    const pr = normalizeWebhook(
      "github",
      headers({ "x-github-event": "pull_request" }),
      JSON.stringify({
        repository: { full_name: "o/r" },
        pull_request: { number: 8, title: "pr", body: "b", html_url: "u", updated_at: "t2" },
      }),
      now,
    );
    expect(mustExist(pr[0], "pr[0]").payload.task.dedupeKey).toBe("github:o/r:pr:8:t2");
  });

  test("notion", () => {
    const events = normalizeWebhook(
      "notion",
      headers(),
      JSON.stringify({
        type: "page.created",
        page: {
          id: "n1",
          last_edited_time: "t",
          url: "u",
          properties: { Name: { title: [{ plain_text: "Roadmap" }] } },
        },
      }),
      now,
    );
    expect(mustExist(events[0], "events[0]").payload.task.title).toBe("Roadmap");
    expect(mustExist(events[0], "events[0]").payload.task.dedupeKey).toBe("notion:n1:t");
  });

  test("unknown integration and malformed JSON yield no events", () => {
    expect(normalizeWebhook("nope", headers(), "{}", now)).toEqual([]);
    expect(normalizeWebhook("linear", headers(), "{not json", now)).toEqual([]);
    expect(normalizeWebhook("linear", headers(), JSON.stringify({ data: {} }), now)).toEqual([]);
  });
});

describe("webhook HTTP route", () => {
  let ctx: TestCtx;
  let server: ReturnType<typeof startHttpServer>;
  let base: string;
  const secret = "gh-secret";

  beforeAll(() => {
    ctx = makeCtx();
    server = startHttpServer(ctx.conductor, {
      token: "api-token",
      port: 0,
      webhookSecrets: { github: secret, linear: "lin-secret", slack: "slack-secret" },
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    void server.stop(true);
  });

  const sign = (body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

  test("a signed github delivery is accepted without a bearer token", async () => {
    const body = JSON.stringify({
      repository: { full_name: "o/r" },
      issue: { number: 1, title: "one", body: "b", html_url: "u", updated_at: "t1" },
    });
    const response = await fetch(`${base}/webhooks/github`, {
      method: "POST",
      headers: { "x-hub-signature-256": sign(body), "x-github-event": "issues" },
      body,
    });
    expect(response.status).toBe(202);
    expect((await jsonObject(response))["accepted"]).toBe(1);
  });

  test("a duplicate delivery inserts nothing", async () => {
    const body = JSON.stringify({
      repository: { full_name: "o/r" },
      issue: { number: 2, title: "two", body: "b", html_url: "u", updated_at: "t2" },
    });
    const send = () =>
      fetch(`${base}/webhooks/github`, {
        method: "POST",
        headers: { "x-hub-signature-256": sign(body), "x-github-event": "issues" },
        body,
      });
    expect((await jsonObject(await send()))["inserted"]).toBe(1);
    expect((await jsonObject(await send()))["inserted"]).toBe(0);
    await ctx.conductor.processOutbox();
    expect(listTasks(ctx.db).filter((t) => t.dedupe_key.includes(":issue:2:"))).toHaveLength(1);
  });

  test("a bad signature is a 401", async () => {
    const body = JSON.stringify({ issue: { number: 3 } });
    const response = await fetch(`${base}/webhooks/github`, {
      method: "POST",
      headers: { "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
      body,
    });
    expect(response.status).toBe(401);
  });

  test("an unconfigured integration is a 401", async () => {
    const response = await fetch(`${base}/webhooks/sentry`, { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
  });

  test("a secret-header integration is verified", async () => {
    const body = JSON.stringify({ data: { id: "i9", identifier: "X-9", title: "nine", updatedAt: "t9" } });
    const bad = await fetch(`${base}/webhooks/linear`, {
      method: "POST",
      headers: { "x-webhook-secret": "wrong" },
      body,
    });
    expect(bad.status).toBe(401);
    const good = await fetch(`${base}/webhooks/linear`, {
      method: "POST",
      headers: { "x-webhook-secret": "lin-secret" },
      body,
    });
    expect(good.status).toBe(202);
  });

  const slackTimestamp = () => String(Math.floor(ctx.clock.now() / 1000));
  const slackSignature = (body: string, timestamp: string) =>
    `v0=${createHmac("sha256", "slack-secret").update(`v0:${timestamp}:${body}`).digest("hex")}`;

  test("the slack challenge is echoed", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "challenge-1" });
    const timestamp = slackTimestamp();
    const response = await fetch(`${base}/webhooks/slack`, {
      method: "POST",
      headers: { "x-slack-signature": slackSignature(body, timestamp), "x-slack-request-timestamp": timestamp },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: "challenge-1" });
  });

  test("a replayed slack request outside the freshness window is rejected", async () => {
    const body = JSON.stringify({ type: "url_verification", challenge: "challenge-2" });
    const timestamp = String(Math.floor(ctx.clock.now() / 1000) - 3600);
    const response = await fetch(`${base}/webhooks/slack`, {
      method: "POST",
      headers: { "x-slack-signature": slackSignature(body, timestamp), "x-slack-request-timestamp": timestamp },
      body,
    });
    expect(response.status).toBe(401);
  });
});
