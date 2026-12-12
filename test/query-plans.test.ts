import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { projectDir } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

function seeded() {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  const conductor = new Conductor({
    db,
    clock,
    runtime: new FakeRuntime({ now: () => clock.now() }),
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
    config: DEFAULT_CONFIG,
  });
  db.query(
    "INSERT INTO workspaces (id,name,root_path,policy_json,created_at,updated_at) VALUES ('w1','w','/tmp','{}',0,0)",
  ).run();
  db.query(
    "INSERT INTO sessions (id,workspace_id,runtime,runtime_session_id,mode,created_at,updated_at) VALUES ('se1','w1','opencode','rt-1','auto',0,0)",
  ).run();
  const insertPlan = db.query(
    "INSERT INTO plans (id,session_id,version,title,goal,status,created_at,updated_at) VALUES (?, 'se1', 1, 't', 'g', ?, ?, ?)",
  );
  const insertStep = db.query(
    "INSERT INTO steps (id,plan_id,plan_version,key,title,description,acceptance_json,depends_on_json,status,priority,max_attempts,attempt_count,created_at,updated_at) VALUES (?, ?, 1, ?, 's', 'd', '[]', '[]', ?, 0, 3, 0, ?, ?)",
  );
  const insertRun = db.query(
    "INSERT INTO runs (id,step_id,session_id,attempt,status,created_at,updated_at) VALUES (?, ?, 'se1', ?, ?, ?, ?)",
  );
  const insertEvent = db.query(
    "INSERT INTO events (id,source,source_event_id,type,payload_json,received_at,dedupe_key,status,created_at,updated_at) VALUES (?, 'test', ?, 'turn_completed', '{}', ?, ?, ?, ?, ?)",
  );
  const insertOutbox = db.query(
    "INSERT INTO outbox (id,topic,payload_json,status,attempts,available_at,created_at,updated_at) VALUES (?, 'test', '{}', ?, 0, ?, ?, ?)",
  );
  for (let i = 0; i < 20; i++) insertPlan.run(`p${i}`, i % 2 === 0 ? "active" : "done", NOW, NOW);
  for (let i = 0; i < 50; i++)
    insertStep.run(`st${i}`, `p${i % 20}`, `k${i}`, i % 2 === 0 ? "ready" : "done", NOW, NOW);
  for (let i = 0; i < 100; i++)
    insertRun.run(`r${i}`, `st${i % 50}`, Math.floor(i / 50) + 1, i % 3 === 0 ? "running" : "succeeded", NOW, NOW);
  for (let i = 0; i < 200; i++)
    insertEvent.run(`e${i}`, `src${i}`, NOW, `d${i}`, i % 2 === 0 ? "pending" : "processed", NOW, NOW);
  for (let i = 0; i < 100; i++) insertOutbox.run(`o${i}`, i % 2 === 0 ? "pending" : "done", NOW, NOW, NOW);
  for (let i = 0; i < 200; i++) {
    db.query("INSERT INTO search_index (kind,entity_id,text,created_at) VALUES ('event',?,?,?)").run(
      `e${i}`,
      `event text ${i}`,
      NOW,
    );
  }
  return { db, conductor, clock };
}

function plan(db: ReturnType<typeof openDatabase>, sql: string, ...params: never[]): string[] {
  return (
    checkedRows(z.object({ detail: z.string() }), db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params)) ?? []
  ).map((row) => row.detail);
}

function expectIndexed(details: string[], forbiddenScan: RegExp, label: string): void {
  if (details.some((detail) => forbiddenScan.test(detail))) {
    console.error(`${label} plan:\n${details.join("\n")}`);
  }
  expect(details.some((detail) => forbiddenScan.test(detail))).toBe(false);
}

describe("query plans on real data", () => {
  test("the queue, lease, outbox, event and FTS queries are indexed", () => {
    const { db } = seeded();

    expectIndexed(
      plan(
        db,
        "SELECT s.id FROM steps s JOIN plans p ON p.id = s.plan_id WHERE p.status = 'active' AND s.status IN ('ready','repairing') ORDER BY s.priority DESC, s.created_at LIMIT 10",
      ),
      /^SCAN s$/,
      "queue",
    );

    expectIndexed(
      plan(
        db,
        "SELECT * FROM leases WHERE session_id = 'se1' AND released_at IS NULL ORDER BY acquired_at DESC LIMIT 1",
      ),
      /^SCAN leases$/,
      "lease",
    );

    expectIndexed(
      plan(db, "SELECT * FROM outbox WHERE status = 'pending' AND available_at <= 1 ORDER BY created_at LIMIT 1"),
      /^SCAN outbox$/,
      "outbox",
    );

    expectIndexed(
      plan(db, "SELECT * FROM events WHERE status = 'pending' ORDER BY received_at LIMIT 1"),
      /^SCAN events$/,
      "events",
    );

    const fts = plan(
      db,
      "SELECT s.kind FROM search_fts JOIN search_index s ON s.id = search_fts.rowid WHERE search_fts MATCH 'event' LIMIT 5",
    );
    expect(fts.some((detail) => /VIRTUAL TABLE|USING INDEX/.test(detail))).toBe(true);
  });

  test("the run-by-step lookup uses an index", () => {
    const { db } = seeded();
    expectIndexed(
      plan(db, "SELECT * FROM runs WHERE step_id = 'st1' ORDER BY attempt DESC LIMIT 1"),
      /^SCAN runs$/,
      "runs by step",
    );
  });

  test("optimize runs once a day", () => {
    const { conductor, clock } = seeded();
    expect(conductor.optimizeDatabase(clock.now())).toBe(true);
    expect(conductor.optimizeDatabase(clock.now() + 1000)).toBe(false);
    expect(conductor.optimizeDatabase(clock.now() + DAY)).toBe(true);
  });
});
