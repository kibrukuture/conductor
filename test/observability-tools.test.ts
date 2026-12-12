import { describe, expect, test } from "bun:test";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { Conductor } from "#src/engine/service.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { InMemoryMetrics } from "#src/telemetry/metrics.ts";
import { numberIn, recordIn, recordsOf, textIn, toolResultOf } from "#test/checked-reads.ts";
import { projectDir } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

const TABLES = ["events", "runs", "steps", "plans", "outbox", "approvals", "budgets", "budget_ledger", "memories"];

function fingerprint(db: ReturnType<typeof openDatabase>): string {
  return TABLES.map((table) => {
    const row = mustExistRow(checkedRow(countRowSchema, db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()), "row");
    return `${table}:${row.n}`;
  }).join(",");
}

async function setup(withMetrics: boolean) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const metrics = withMetrics ? new InMemoryMetrics() : undefined;
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
    metrics,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy } },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "o", rootPath: PROJECT_ROOT }),
    "conductor.registerWorkspace({ name:  o , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "observed plan",
    goal: "g",
    steps: [{ key: "obs-step", title: "one", description: "d", acceptance: [] }],
  });
  conductor.submitPlan(plan.id);
  await conductor.tick();
  await conductor.tick();
  return { db, conductor, plan };
}

async function call(conductor: Conductor, name: string, args: Record<string, unknown> = {}) {
  const response = await handleMcpMessage(conductor, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const result = toolResultOf(response?.result);
  expect(result.isError).toBe(false);
  const parsed: unknown = JSON.parse(mustExist(result.content[0], "result.content[0]").text);
  return parsed;
}

describe("agent-visible observability", () => {
  test("runs_list returns real rows and honors the limit", async () => {
    const { conductor } = await setup(true);
    const all = recordsOf(await call(conductor, "conductor_runs_list"));
    expect(all.length).toBe(1);
    const run = mustExist(all[0], "run");
    expect(textIn(run, "stepKey")).toBe("obs-step");
    expect(textIn(run, "status")).toBe("succeeded");
    expect(numberIn(run, "startedAt")).toBeGreaterThan(0);
    expect(recordsOf(await call(conductor, "conductor_runs_list", { limit: 1 })).length).toBe(1);
    expect(recordsOf(await call(conductor, "conductor_runs_list", { limit: 10_000 })).length).toBeLessThanOrEqual(100);
  });

  test("events_recent returns real rows and honors the limit", async () => {
    const { conductor } = await setup(true);
    const events = recordsOf(await call(conductor, "conductor_events_recent"));
    expect(events.length).toBeGreaterThanOrEqual(1);
    const event = mustExist(events[0], "event");
    expect(textIn(event, "type")).toBe("turn_completed");
    expect(textIn(event, "status")).toBe("processed");
    expect(recordsOf(await call(conductor, "conductor_events_recent", { limit: 1 })).length).toBe(1);
  });

  test("metrics_get returns the snapshot, or a clear empty result", async () => {
    const withMetrics = await setup(true);
    const snapshot = recordIn(recordOf(await call(withMetrics.conductor, "conductor_metrics_get")), "counters");
    expect(numberIn(snapshot, "runs_started")).toBe(1);
    expect(numberIn(snapshot, "runs_succeeded")).toBe(1);

    const without = await setup(false);
    const empty = recordOf(await call(without.conductor, "conductor_metrics_get"));
    expect(recordIn(empty, "counters")).toEqual({});
    expect(textIn(empty, "note")).toContain("not configured");
  });

  test("the tools are read-only: the database fingerprint is unchanged", async () => {
    const { db, conductor } = await setup(true);
    const before = fingerprint(db);
    await call(conductor, "conductor_runs_list");
    await call(conductor, "conductor_events_recent");
    await call(conductor, "conductor_metrics_get");
    await call(conductor, "conductor_status");
    expect(fingerprint(db)).toBe(before);
  });

  test("a limit of zero or a negative one is clamped, not an error", async () => {
    const { conductor } = await setup(true);
    expect(recordsOf(await call(conductor, "conductor_runs_list", { limit: 0 })).length).toBe(1);
    expect(recordsOf(await call(conductor, "conductor_events_recent", { limit: -5 })).length).toBe(1);
  });
});
