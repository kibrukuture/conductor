import { describe, expect, test } from "bun:test";
import { pollRuntime, reapStaleThreads } from "#src/capabilities/runs/index.ts";
import { createPlan } from "#src/engine/domain/plans.ts";
import { decodePlanRow } from "#src/engine/row-decoders.ts";
import { statusLine } from "#src/engine/status-line.ts";
import { FakeRuntime } from "#src/runtime/runtime/fake.ts";
import type { TrackedRun } from "#src/runtime/runtime.ts";
import { mergeConfig } from "#src/shared/config.ts";
import { DEFAULT_CONFIG } from "#src/shared/config-defaults.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function seededDatabase() {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES (?,?,?,?,?,?)",
  ).run("ws", "ws", "/nowhere", "{}", NOW, NOW);
  db.query(
    `INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, thread_busy_since, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run("se", "ws", "t3code", "thread-1", "on", NOW - 600_000, NOW, NOW);
  return db;
}

describe("a database row is checked when it is read", () => {
  test("a row of another shape stops the read and names the column", () => {
    const db = openDatabase(":memory:");
    expect(() => checkedRow(idRowSchema, db.query("SELECT 7 AS id").get())).toThrow("id:");
    expect(() => checkedRows(countRowSchema, db.query("SELECT NULL AS n").all())).toThrow("n:");
  });

  test("no row is null, and good rows pass", () => {
    const db = openDatabase(":memory:");
    expect(checkedRow(idRowSchema, db.query("SELECT 'a' AS id WHERE 0").get())).toBeNull();
    expect(checkedRows(countRowSchema, db.query("SELECT 1 AS n UNION ALL SELECT 2").all())).toEqual([
      { n: 1 },
      { n: 2 },
    ]);
  });
});

describe("queries over no rows return null, not a number", () => {
  test("a stuck session with no earlier record is still freed", () => {
    expect(reapStaleThreads(seededDatabase(), NOW, 60_000)).toBe(1);
  });

  test("the status line works on a project without plans", () => {
    expect(statusLine({ db: openDatabase(":memory:"), now: () => NOW })).toContain("no active plan");
  });

  test("a planning turn is polled with the run id it has", async () => {
    const db = seededDatabase();
    db.query(
      "INSERT INTO planning_requests (id, session_id, goal, status, run_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?)",
    ).run("pr", "se", "goal", "pending", "run-1", NOW, NOW);
    const runtime = new FakeRuntime();
    const polled: TrackedRun[] = [];
    runtime.poll = (trackedRuns = []) => {
      polled.push(...trackedRuns);
      return Promise.resolve([]);
    };
    await pollRuntime(db, runtime);
    expect(polled).toEqual([{ runId: "pr", sessionId: "thread-1", runtimeRunId: "run-1" }]);
  });
});

describe("what is stored or configured is checked, not trusted", () => {
  const STEP = {
    key: "one",
    title: "One",
    description: "",
    acceptance: [{ kind: "command" as const, command: "true" }],
  };

  function planWith(db: ReturnType<typeof seededDatabase>, finalCheck: unknown[]) {
    return createPlan(db, { sessionId: "se", title: "t", goal: "g", steps: [STEP], finalCheck, now: NOW });
  }

  test("a final check of an unknown shape is refused before the plan exists", () => {
    const db = seededDatabase();
    expect(() => planWith(db, [{ kind: "hope" }])).toThrow("final check");
    expect(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM plans").get())).toEqual({ n: 0 });
    expect(planWith(db, [{ kind: "command", command: "true" }]).status).toBe("draft");
  });

  test("a whole-number column that holds a fraction is refused", () => {
    const db = seededDatabase();
    const plan = planWith(db, []);
    expect(() => decodePlanRow({ ...plan, version: 1.5 })).toThrow("plans.version");
  });

  test("a config field of the wrong kind is refused by name, and the defaults stay untouched", () => {
    const before = JSON.stringify(DEFAULT_CONFIG);
    expect(() => mergeConfig(DEFAULT_CONFIG, { daemon: { tickMs: "fast" } })).toThrow("daemon.tickMs");
    expect(() => mergeConfig(DEFAULT_CONFIG, { http: { port: Number("x") } })).toThrow("http.port");
    const merged = mergeConfig(DEFAULT_CONFIG, { daemon: { tickMs: 7 }, approvals: { channels: ["slack"] } });
    expect(merged.daemon.tickMs).toBe(7);
    expect(merged.daemon.leaseTtlMs).toBe(DEFAULT_CONFIG.daemon.leaseTtlMs);
    expect(merged.approvals.channels).toEqual(["slack"]);
    expect(JSON.stringify(DEFAULT_CONFIG)).toBe(before);
  });
});
