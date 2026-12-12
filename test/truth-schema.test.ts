import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { asRecord, mustExist } from "#src/shared/core.ts";
import { MIGRATIONS, migrate, openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function columnNames(db: Database, table: string): string[] {
  return checkedRows(z.object({ name: z.string() }), db.query(`PRAGMA table_info(${table})`).all()).map(
    (column) => column.name,
  );
}

function seed(db: Database): void {
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES (?, ?, ?, '{}', ?, ?)",
  ).run("ws1", "ws", "/tmp/ws", NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES (?, ?, 'opencode', 'rt1', 'auto', ?, ?)",
  ).run("se1", "ws1", NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES (?, ?, 1, 'p', 'g', 'active', ?, ?)",
  ).run("pl1", "se1", NOW, NOW);
  db.query(
    "INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at) VALUES (?, ?, 1, 's1', 'one', 'd', '[]', '[]', 'ready', ?, ?)",
  ).run("st1", "pl1", NOW, NOW);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES (?, ?, ?, 1, 'queued', ?, ?)",
  ).run("rn1", "st1", "se1", NOW, NOW);
}

describe("truth schema", () => {
  test("runs carry the commit, tree, evidence and worktree columns", () => {
    const db = openDatabase(":memory:");
    const columns = columnNames(db, "runs");
    for (const name of [
      "base_commit",
      "result_commit",
      "result_tree",
      "changed_paths_json",
      "evidence_hash",
      "evidence_path",
      "worktree_path",
      "no_code_change",
    ]) {
      expect(columns).toContain(name);
    }
    seed(db);
    const run = mustExist(asRecord(db.query("SELECT * FROM runs WHERE id = 'rn1'").get()), "row");
    expect(run["result_commit"]).toBeNull();
    expect(run["no_code_change"]).toBe(0);
    expect(() => db.query("UPDATE runs SET changed_paths_json = 'not json' WHERE id = 'rn1'").run()).toThrow();
    db.query("UPDATE runs SET changed_paths_json = '[\"src/a.ts\"]' WHERE id = 'rn1'").run();
  });

  test("steps accept stale and unverified, and reject anything else", () => {
    const db = openDatabase(":memory:");
    seed(db);
    for (const status of ["stale", "unverified"]) {
      db.query("UPDATE steps SET status = ? WHERE id = 'st1'").run(status);
      const stored = mustExist(
        checkedRow(z.object({ status: z.string() }), db.query("SELECT status FROM steps WHERE id = 'st1'").get()),
        "row",
      );
      expect(stored.status).toBe(status);
    }
    expect(() => db.query("UPDATE steps SET status = 'nonsense' WHERE id = 'st1'").run()).toThrow();
    const sql = mustExist(
      checkedRow(
        z.object({ sql: z.string() }),
        db.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get(),
      ),
      "row",
    ).sql;
    expect(sql).toContain("'stale'");
    expect(sql).toContain("'unverified'");
  });

  test("truth_events is the hash-chained log", () => {
    const db = openDatabase(":memory:");
    seed(db);
    const columns = columnNames(db, "truth_events");
    for (const name of [
      "id",
      "step_id",
      "run_id",
      "event",
      "commit_sha",
      "tree_sha",
      "evidence_hash",
      "payload_json",
      "prev_hash",
      "hash",
      "created_at",
      "updated_at",
    ]) {
      expect(columns).toContain(name);
    }
    db.query(
      `INSERT INTO truth_events (id, step_id, run_id, event, commit_sha, tree_sha, evidence_hash, payload_json, prev_hash, hash, created_at, updated_at)
       VALUES ('te1', 'st1', 'rn1', 'step.done', 'abc', 'tree', 'ev', '{"ok":true}', NULL, 'h1', ?, ?)`,
    ).run(NOW, NOW);
    expect(db.query("SELECT COUNT(*) AS n FROM truth_events").get()).toEqual({ n: 1 });
    expect(() =>
      db
        .query(
          `INSERT INTO truth_events (id, step_id, event, hash, created_at, updated_at)
         VALUES ('te2', 'st1', 'step.done', 'h1', ?, ?)`,
        )
        .run(NOW, NOW),
    ).toThrow();
    expect(() =>
      db
        .query(
          `INSERT INTO truth_events (id, step_id, event, payload_json, hash, created_at, updated_at)
         VALUES ('te3', 'st1', 'bad.json', 'not json', 'h3', ?, ?)`,
        )
        .run(NOW, NOW),
    ).toThrow();
    expect(() =>
      db
        .query(
          `INSERT INTO truth_events (id, step_id, event, hash, created_at, updated_at)
         VALUES ('te4', 'missing', 'step.done', 'h4', ?, ?)`,
        )
        .run(NOW, NOW),
    ).toThrow();
    const indexes = checkedRows(
      z.object({ name: z.string() }),
      db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'truth_events'").all(),
    ).map((index) => index.name);
    expect(indexes).toContain("ux_truth_events_hash");
    expect(indexes).toContain("ix_truth_events_step");
    expect(indexes).toContain("ix_truth_events_run");
  });

  test("an existing v18 database upgrades without losing rows or keys", () => {
    const db = openDatabase(":memory:", { migrations: MIGRATIONS.filter((migration) => migration.version <= 18) });
    seed(db);
    migrate(db, MIGRATIONS);
    const step = mustExist(asRecord(db.query("SELECT * FROM steps WHERE id = 'st1'").get()), "row");
    expect(step["key"]).toBe("s1");
    expect(step["status"]).toBe("ready");
    const run = mustExist(asRecord(db.query("SELECT * FROM runs WHERE id = 'rn1'").get()), "row");
    expect(run["result_commit"]).toBeNull();
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    db.query("UPDATE steps SET status = 'stale' WHERE id = 'st1'").run();
    expect(
      mustExist(
        checkedRow(z.object({ status: z.string() }), db.query("SELECT status FROM steps WHERE id = 'st1'").get()),
        "row",
      ).status,
    ).toBe("stale");
  });

  test("the migration set stays append-only and ordered", () => {
    const versions = MIGRATIONS.map((migration) => migration.version);
    expect(new Set(versions).size).toBe(versions.length);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    expect(Math.max(...versions)).toBe(56);
  });
});
