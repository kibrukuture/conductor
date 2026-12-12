import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { projectDir } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

const DAY = 86_400_000;

function setup(retention: ConductorConfig["retention"]) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const conductor = new Conductor({
    db,
    clock,
    runtime: new FakeRuntime({ now: () => clock.now() }),
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
    config: { ...DEFAULT_CONFIG, retention },
  });
  return { db, clock, conductor };
}

function insertEvent(db: ReturnType<typeof openDatabase>, id: string, status: string, at: number) {
  db.query(
    `INSERT INTO events (id, source, source_event_id, type, payload_json, received_at, dedupe_key, status, created_at, updated_at)
     VALUES (?, 'test', ?, 'session_idle', '{}', ?, ?, ?, ?, ?)`,
  ).run(id, id, at, `${id}`, status, at, at);
}

describe("retention", () => {
  test("old processed events are pruned and pending ones stay", () => {
    const { db, clock, conductor } = setup({ eventsDays: 1, auditDays: 1, outboxDays: 0 });
    const now = clock.now();
    insertEvent(db, "old-processed", "processed", now - 2 * DAY);
    insertEvent(db, "old-pending", "pending", now - 2 * DAY);
    insertEvent(db, "new-processed", "processed", now - 1000);
    db.query(
      "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, at, created_at, updated_at) VALUES ('a-old','x','old.action','e','1',?,?,?),( 'a-new','x','new.action','e','1',?,?,?)",
    ).run(now - 2 * DAY, now - 2 * DAY, now - 2 * DAY, now - 1000, now - 1000, now - 1000);

    const pruned = conductor.pruneHistory(now);
    expect(pruned.events).toBe(1);
    expect(pruned.audit).toBe(1);
    const ids = checkedRows(idRowSchema, db.query("SELECT id FROM events ORDER BY id").all()).map((r) => r.id);
    expect(ids).toEqual(["new-processed", "old-pending"]);
    expect(db.query("SELECT id FROM audit_log WHERE id = 'a-old'").get()).toBeNull();
    const marker = mustExistRow(
      checkedRow(
        z.object({ after_json: z.string() }),
        db.query("SELECT after_json FROM audit_log WHERE action = 'retention.pruned'").get(),
      ),
      "row",
    );
    expect(marker.after_json).toContain('"events":1');
  });

  test("zero keeps everything", () => {
    const { db, clock, conductor } = setup({ eventsDays: 0, auditDays: 0, outboxDays: 0 });
    const now = clock.now();
    insertEvent(db, "old", "processed", now - 365 * DAY);
    expect(conductor.pruneHistory(now)).toEqual({ events: 0, audit: 0, outbox: 0 });
    expect(mustExistRow(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM events").get()), "row").n).toBe(
      1,
    );
  });

  test("the prune runs at most once an hour", () => {
    const { db, clock, conductor } = setup({ eventsDays: 1, auditDays: 0, outboxDays: 0 });
    const now = clock.now();
    insertEvent(db, "e1", "processed", now - 2 * DAY);
    expect(conductor.pruneHistory(now).events).toBe(1);
    insertEvent(db, "e2", "processed", now - 2 * DAY);
    expect(conductor.pruneHistory(now + 1000).events).toBe(0);
    expect(conductor.pruneHistory(now + 61 * 60_000).events).toBe(1);
  });

  test("a tick prunes when configured", () => {
    const { db, clock, conductor } = setup({ eventsDays: 1, auditDays: 0, outboxDays: 0 });
    insertEvent(db, "old", "processed", clock.now() - 2 * DAY);
    void conductor.tick();
    expect(
      mustExistRow(
        checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM events WHERE id = 'old'").get()),
        "row",
      ).n,
    ).toBe(0);
  });
});
