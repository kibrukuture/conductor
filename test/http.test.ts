import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startHttpServer } from "#src/app/http.ts";
import { makeCtx, type TestCtx, THREE_STEPS } from "#test/helpers.ts";

const TOKEN = "test-token";

describe("http api", () => {
  let ctx: TestCtx;
  let server: ReturnType<typeof startHttpServer>;
  let base: string;

  beforeAll(() => {
    ctx = makeCtx();
    server = startHttpServer(ctx.conductor, { token: TOKEN, port: 0 });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    void server.stop(true);
  });

  const call = (path: string, init: RequestInit = {}, token = TOKEN) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
        ...(init.headers as Record<string, string> | undefined),
      },
    });

  test("rejects a request without the bearer token", async () => {
    const response = await call("/health", {}, "");
    expect(response.status).toBe(401);
  });

  test("health and status", async () => {
    const health = await call("/health");
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
    const status = await call("/status");
    expect(((await status.json()) as { daemon: string }).daemon).toBe("daemon-a");
  });

  test("sessions list and get", async () => {
    const list = (await (await call("/sessions")).json()) as unknown[];
    expect(list.length).toBe(1);
    const one = await call(`/sessions/${ctx.sessionId}`);
    expect(((await one.json()) as { id: string }).id).toBe(ctx.sessionId);
  });

  test("classify is a POST that stores the decision", async () => {
    const response = await call(`/sessions/${ctx.sessionId}/classify`, {
      method: "POST",
      body: JSON.stringify({ request: "Build a REST API with auth, tests, and docs" }),
    });
    const body = (await response.json()) as { classification: { decision: string }; approval: { id: string } };
    expect(body.classification.decision).toBe("ask");
    expect(body.approval.id).toBeTruthy();
  });

  test("plans can be created and read", async () => {
    ctx.conductor.attachSession(ctx.sessionId, "tester");
    const created = await call("/plans", {
      method: "POST",
      body: JSON.stringify({
        sessionId: ctx.sessionId,
        title: "http plan",
        goal: "g",
        steps: THREE_STEPS,
      }),
    });
    expect(created.status).toBe(201);
    const plan = (await created.json()) as { id: string };
    const read = (await (await call(`/plans/${plan.id}`)).json()) as { steps: unknown[] };
    expect(read.steps.length).toBe(3);
  });

  test("unknown routes return 404", async () => {
    const response = await call("/nope");
    expect(response.status).toBe(404);
  });
});
