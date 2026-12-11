import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { HttpMetricsExporter, InMemoryMetrics, metricKey } from "#src/telemetry/metrics.ts";
import { decoded, fetchDouble, projectDir } from "#test/helpers.ts";

const PROJECT_ROOT = projectDir();

describe("in-memory metrics", () => {
  test("counters and gauges with sorted tags", () => {
    const metrics = new InMemoryMetrics();
    metrics.increment("runs_started");
    metrics.increment("runs_started");
    metrics.increment("runs_failed", { reason: "timeout", runtime: "t3code" });
    metrics.gauge("queue_depth", 3);
    const snapshot = metrics.snapshot();
    expect(snapshot.counters["runs_started"]).toBe(2);
    expect(snapshot.counters["runs_failed{reason=timeout,runtime=t3code}"]).toBe(1);
    expect(snapshot.gauges["queue_depth"]).toBe(3);
    expect(metricKey("x", { b: "2", a: "1" })).toBe("x{a=1,b=2}");
  });
});

describe("metrics exporter", () => {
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

  test("posts a batch of events with the api key and resets counters", async () => {
    received = [];
    const metrics = new InMemoryMetrics();
    metrics.increment("runs_started");
    metrics.increment("runs_succeeded");
    metrics.gauge("approvals_pending", 2);
    const exporter = new HttpMetricsExporter(metrics, {
      endpoint: `http://127.0.0.1:${server.port}/capture`,
      apiKey: "phk_test",
      now: () => 1_700_000_000_000,
    });
    expect(await exporter.flush()).toBe(true);
    expect(received.length).toBe(1);
    expect(mustExist(received[0], "received[0]").headers.get("authorization")).toBe("Bearer phk_test");
    const events = decoded(
      mustExist(received[0], "received[0]").body,
      z.array(z.object({ event: z.string(), properties: z.record(z.string(), z.unknown()), timestamp: z.string() })),
    );
    expect(events.map((e) => e.event)).toEqual(["runs_started", "runs_succeeded", "approvals_pending"]);
    expect(mustExist(events[0], "events[0]").properties).toEqual({ count: 1, kind: "counter" });
    expect(mustExist(events[2], "events[2]").properties).toEqual({ value: 2, kind: "gauge" });
    expect(mustExist(events[0], "events[0]").timestamp).toBe(new Date(1_700_000_000_000).toISOString());
    expect(metrics.snapshot().counters).toEqual({});
    expect(metrics.snapshot().gauges["approvals_pending"]).toBe(2);
  });

  test("an export failure is swallowed", async () => {
    const metrics = new InMemoryMetrics();
    metrics.increment("runs_started");
    const failing = new HttpMetricsExporter(metrics, {
      endpoint: `http://127.0.0.1:${server.port}/capture`,
      fetch: fetchDouble(async () => {
        await Promise.resolve();
        return new Response("no", { status: 500 });
      }),
    });
    expect(await failing.flush()).toBe(false);
    const throwing = new HttpMetricsExporter(metrics, {
      endpoint: "http://127.0.0.1:1/nope",
      fetch: fetchDouble(async () => {
        await Promise.resolve();
        throw new Error("offline");
      }),
    });
    expect(await throwing.flush()).toBe(false);
    expect(metrics.snapshot().counters["runs_started"]).toBe(1);
  });

  test("an empty snapshot sends nothing", async () => {
    received = [];
    const exporter = new HttpMetricsExporter(new InMemoryMetrics(), {
      endpoint: `http://127.0.0.1:${server.port}/capture`,
    });
    expect(await exporter.flush()).toBe(true);
    expect(received.length).toBe(0);
  });
});

describe("conductor metrics", () => {
  test("a dispatched step records runs_started and steps_dispatched", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt", "ws");
    const metrics = new InMemoryMetrics();
    const conductor = new Conductor({ db, clock, runtime, ownerId: "m", workspaceRoot: PROJECT_ROOT, metrics });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "m", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  m , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    conductor.attachSession(session.id, "t");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const submitted = conductor.submitPlan(plan.id);
    expect(metrics.snapshot().gauges["approvals_pending"]).toBe(1);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "t");
    await conductor.tick();
    expect(metrics.snapshot().counters["runs_started"]).toBe(1);
    expect(metrics.snapshot().counters["steps_dispatched"]).toBe(1);
    await conductor.tick();
    expect(metrics.snapshot().counters["runs_succeeded"]).toBe(1);
  });

  test("a failed verification is counted", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt", "ws");
    const metrics = new InMemoryMetrics();
    const conductor = new Conductor({ db, clock, runtime, ownerId: "m", workspaceRoot: PROJECT_ROOT, metrics });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "m", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  m , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    conductor.attachSession(session.id, "t");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [
        {
          key: "s1",
          title: "one",
          description: "d",
          acceptance: [{ kind: "file", path: "missing.txt", contains: "x" }],
          maxAttempts: 1,
        },
      ],
    });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "t");
    await conductor.tick();
    await conductor.tick();
    expect(metrics.snapshot().counters["verifications_failed"]).toBe(1);
  });
});
