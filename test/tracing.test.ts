import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { HttpSpanExporter, RecordingTracer } from "#src/telemetry/tracing.ts";
import { decoded, fetchDouble } from "#test/helpers.ts";

const HEX_TRACE = /^[0-9a-f]{32}$/;
const HEX_SPAN = /^[0-9a-f]{16}$/;

describe("tracer and OTLP exporter", () => {
  let server: ReturnType<typeof Bun.serve>;
  let received: { headers: Headers; body: unknown }[] = [];

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        received.push({ headers: req.headers, body: await req.json() });
        return new Response("{}", { status: 200 });
      },
    });
  });

  afterAll(() => {
    void server.stop(true);
  });

  test("spans export as a valid OTLP JSON document with hex ids", async () => {
    received = [];
    const tracer = new RecordingTracer();
    const span = tracer.startSpan("conductor.test", { stepKey: "s1", attempt: 2 });
    span.end("error", { reason: "boom" });
    const exporter = new HttpSpanExporter(tracer, {
      endpoint: `http://127.0.0.1:${server.port}/v1/traces`,
      apiKey: "key",
      serviceName: "conductor-test",
    });
    expect(await exporter.flush()).toBe(true);
    expect(received.length).toBe(1);
    expect(mustExist(received[0], "received[0]").headers.get("authorization")).toBe("Bearer key");

    const resourceSpans = decoded(
      mustExist(received[0], "received[0]").body,
      z.object({
        resourceSpans: z.array(
          z.object({
            resource: z.object({
              attributes: z.array(z.object({ key: z.string(), value: z.object({ stringValue: z.string() }) })),
            }),
            scopeSpans: z.array(
              z.object({
                scope: z.object({ name: z.string() }),
                spans: z.array(
                  z.object({
                    traceId: z.string(),
                    spanId: z.string(),
                    name: z.string(),
                    kind: z.number(),
                    status: z.object({ code: z.number() }),
                    startTimeUnixNano: z.string(),
                    attributes: z.array(
                      z.object({
                        key: z.string(),
                        value: z.object({ stringValue: z.string().optional(), intValue: z.string().optional() }),
                      }),
                    ),
                  }),
                ),
              }),
            ),
          }),
        ),
      }),
    ).resourceSpans;
    expect(mustExist(resourceSpans[0], "resourceSpans[0]").resource.attributes[0]).toEqual({
      key: "service.name",
      value: { stringValue: "conductor-test" },
    });
    const scope = mustExist(mustExist(resourceSpans[0], "resourceSpans[0]").scopeSpans[0], "scopeSpans[0]");
    expect(scope.scope.name).toBe("conductor");
    const exported = mustExist(scope.spans[0], "scope.spans[0]");
    expect(exported.traceId).toMatch(HEX_TRACE);
    expect(exported.spanId).toMatch(HEX_SPAN);
    expect(exported.name).toBe("conductor.test");
    expect(exported.kind).toBe(1);
    expect(exported.status.code).toBe(2);
    expect(exported.startTimeUnixNano).toMatch(/^\d+$/);
    expect(exported.attributes).toContainEqual({ key: "stepKey", value: { stringValue: "s1" } });
    expect(exported.attributes).toContainEqual({ key: "attempt", value: { intValue: "2" } });
    // A successful export drains the buffer.
    expect(tracer.spans.length).toBe(0);
  });

  test("an export failure is swallowed and the spans are kept", async () => {
    const tracer = new RecordingTracer();
    tracer.startSpan("x").end();
    const failing = new HttpSpanExporter(tracer, {
      endpoint: `http://127.0.0.1:${server.port}/v1/traces`,
      fetch: fetchDouble(async () => {
        await Promise.resolve();
        return new Response("no", { status: 500 });
      }),
    });
    expect(await failing.flush()).toBe(false);
    const throwing = new HttpSpanExporter(tracer, {
      endpoint: "http://127.0.0.1:1/nope",
      fetch: fetchDouble(async () => {
        await Promise.resolve();
        throw new Error("offline");
      }),
    });
    expect(await throwing.flush()).toBe(false);
    expect(tracer.spans.length).toBe(1);
  });
});

describe("conductor spans", () => {
  test("a dispatched and verified step produces dispatch and verify spans", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-trace-"));
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt-1", "ws");
    const tracer = new RecordingTracer();
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      tracer,
      config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true } },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "t", rootPath: root }),
      "conductor.registerWorkspace({ name:  t , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);
    await conductor.tick();
    await conductor.tick();

    const spans = tracer.spans;
    const dispatch = mustExist(
      spans.find((s) => s.name === "conductor.dispatch"),
      "spans.find((s) => s.name ===  conductor.dispatch )",
    );
    const verify = mustExist(
      spans.find((s) => s.name === "conductor.verify"),
      "spans.find((s) => s.name ===  conductor.verify )",
    );
    expect(dispatch).toBeDefined();
    expect(verify).toBeDefined();
    expect(dispatch.attributes["planId"]).toBe(plan.id);
    expect(dispatch.attributes["stepKey"]).toBe("s1");
    expect(dispatch.status).toBe("ok");
    expect(dispatch.attributes["runId"]).toBeTruthy();
    expect(verify.attributes["runId"]).toBe(dispatch.attributes["runId"]);
    expect(verify.status).toBe("ok");
  });
});
