import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { jsonRecord } from "#test/checked-reads.ts";
import { projectDir } from "#test/conductor-fixture.ts";

const PROJECT_ROOT = projectDir();

const DAY = 86_400_000;

function setup(retention: Partial<ConductorConfig["retention"]> = {}) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const conductor = new Conductor({
    db,
    clock,
    runtime: new FakeRuntime({ now: () => clock.now() }),
    ownerId: "daemon-a",
    workspaceRoot: PROJECT_ROOT,
    config: { ...DEFAULT_CONFIG, retention: { ...DEFAULT_CONFIG.retention, ...retention } },
  });
  return { db, clock, conductor };
}

function insertOutbox(db: ReturnType<typeof openDatabase>, id: string, status: string, at: number) {
  db.query(
    `INSERT INTO outbox (id, topic, payload_json, status, attempts, available_at, created_at, updated_at)
     VALUES (?, 'test', '{}', ?, 1, ?, ?, ?)`,
  ).run(id, status, at, at, at);
}

describe("outbox dead-letter retention", () => {
  test("an old failed row is pruned while pending and recent failed rows stay", () => {
    const { db, clock, conductor } = setup({ outboxDays: 1 });
    const now = clock.now();
    insertOutbox(db, "old-failed", "failed", now - 2 * DAY);
    insertOutbox(db, "old-pending", "pending", now - 2 * DAY);
    insertOutbox(db, "recent-failed", "failed", now - 1000);
    const pruned = conductor.pruneHistory(now);
    expect(pruned.outbox).toBe(1);
    const ids = checkedRows(idRowSchema, db.query("SELECT id FROM outbox ORDER BY id").all()).map((row) => row.id);
    expect(ids).toEqual(["old-pending", "recent-failed"]);
    const marker = mustExistRow(
      checkedRow(
        z.object({ after_json: z.string() }),
        db.query("SELECT after_json FROM audit_log WHERE action = 'retention.pruned'").get(),
      ),
      "row",
    );
    expect(jsonRecord(marker.after_json)["outbox"]).toBe(1);
  });

  test("zero keeps everything", () => {
    const { db, clock, conductor } = setup({ outboxDays: 0 });
    insertOutbox(db, "old-failed", "failed", clock.now() - 365 * DAY);
    expect(conductor.pruneHistory(clock.now()).outbox).toBe(0);
    expect(mustExistRow(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM outbox").get()), "row").n).toBe(
      1,
    );
  });

  test("a processing row is never pruned", () => {
    const { db, clock, conductor } = setup({ outboxDays: 1 });
    insertOutbox(db, "stuck-processing", "processing", clock.now() - 2 * DAY);
    conductor.pruneHistory(clock.now());
    expect(mustExistRow(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM outbox").get()), "row").n).toBe(
      1,
    );
  });
});
