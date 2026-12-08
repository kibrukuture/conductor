import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { startHttpServer } from "#src/app/http.ts";
import { rows } from "#src/shared/core.ts";
import { decoded, headersOf, jsonObject, makeCtx, type TestCtx, THREE_STEPS } from "#test/helpers.ts";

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
        ...headersOf(init),
      },
    });

  test("rejects a request without the bearer token", async () => {
    const response = await call("/health", {}, "");
    expect(response.status).toBe(401);
  });

  test("health and status", async () => {
    const health = await call("/health");
    expect(health.status).toBe(200);
    expect((await jsonObject(health))["ok"]).toBe(true);
    const status = await call("/status");
    expect((await jsonObject(status))["daemon"]).toBe("daemon-a");
  });

  test("sessions list and get", async () => {
    const list = rows<unknown>(await (await call("/sessions")).json());
    expect(list.length).toBe(1);
    const one = await call(`/sessions/${ctx.sessionId}`);
    expect((await jsonObject(one))["id"]).toBe(ctx.sessionId);
  });

  test("classify is a POST that stores the decision", async () => {
    const response = await call(`/sessions/${ctx.sessionId}/classify`, {
      method: "POST",
      body: JSON.stringify({ request: "Build a REST API with auth, tests, and docs" }),
    });
    const body = decoded(
      await response.json(),
      z.object({ classification: z.object({ decision: z.string() }), approval: z.object({ id: z.string() }) }),
    );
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
    const plan = decoded(await created.json(), z.object({ id: z.string() }));
    const read = decoded(await (await call(`/plans/${plan.id}`)).json(), z.object({ steps: z.array(z.unknown()) }));
    expect(read.steps.length).toBe(3);
  });

  test("unknown routes return 404", async () => {
    const response = await call("/nope");
    expect(response.status).toBe(404);
  });
});
