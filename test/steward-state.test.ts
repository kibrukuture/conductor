import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function tableNames(db: Database): string[] {
  return checkedRows(
    z.object({ name: z.string() }),
    db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all(),
  ).map((row) => row.name);
}

function columnNames(db: Database, table: string): string[] {
  return checkedRows(z.object({ name: z.string() }), db.query(`PRAGMA table_info(${table})`).all()).map(
    (row) => row.name,
  );
}

function rowCount(db: Database, table: string): number {
  return checkedRow(countRowSchema, db.query(`SELECT COUNT(*) AS n FROM ${table}`).get())?.n ?? 0;
}

function expectContains(actual: readonly string[], expected: readonly string[]): void {
  for (const name of expected) expect(actual).toContain(name);
}

function seed(db: Database): void {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws','/tmp',?,?)").run(
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at)
     VALUES ('pl', 'se', 1, 'plan', 'goal', 'draft', ?, ?)`,
  ).run(NOW, NOW);
}

function insertDecision(db: Database, id: string, key: string, action = "waiting"): void {
  db.query(
    `INSERT INTO steward_decisions (id, workspace_id, action, fencing_token, idempotency_key, created_at)
     VALUES (?, 'ws', ?, 1, ?, ?)`,
  ).run(id, action, key, NOW);
}

function insertDeferral(db: Database, planId: string): void {
  db.query(
    `INSERT INTO steward_deferrals (plan_id, workspace_id, deferred_by, reason, deferred_at, created_at, updated_at)
     VALUES (?, 'ws', 'owner', 'later', ?, ?, ?)`,
  ).run(planId, NOW, NOW, NOW);
}

describe("the Steward state migration", () => {
  test("a fresh database applies the migration", () => {
    const db = openDatabase(":memory:");
    expectContains(tableNames(db), ["steward_state", "steward_decisions", "steward_deferrals"]);
    const applied = checkedRow(
      z.object({ name: z.string() }),
      db.query("SELECT name FROM schema_migrations WHERE version = 31").get(),
    );
    expect(applied?.name).toBe("steward_state");
    expectContains(columnNames(db, "steward_state"), [
      "workspace_id",
      "lease_owner",
      "lease_expires_at",
      "fencing_token",
      "paused",
      "consecutive_failures",
      "last_decision_at",
      "last_plan_id",
      "last_progress_at",
      "last_progress_plan_id",
      "updated_at",
    ]);
    expectContains(columnNames(db, "steward_decisions"), [
      "id",
      "workspace_id",
      "observed_plan_id",
      "observed_status",
      "observed_finish",
      "chosen_plan_id",
      "action",
      "reason",
      "fencing_token",
      "idempotency_key",
      "created_at",
    ]);
    expectContains(columnNames(db, "steward_deferrals"), [
      "plan_id",
      "workspace_id",
      "deferred_by",
      "reason",
      "deferred_at",
      "created_at",
      "updated_at",
    ]);
  });

  test("the requested indexes exist", () => {
    const db = openDatabase(":memory:");
    const indexes = checkedRows(
      z.object({ name: z.string() }),
      db.query("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name").all(),
    ).map((row) => row.name);
    expectContains(indexes, [
      "ix_steward_state_lease",
      "ix_steward_decisions_workspace",
      "ix_steward_deferrals_workspace",
    ]);
  });

  test("an unknown action is rejected", () => {
    const db = openDatabase(":memory:");
    seed(db);
    expect(() => insertDecision(db, "d1", "key-1", "bogus")).toThrow();
  });

  test("the stalled action is accepted", () => {
    const db = openDatabase(":memory:");
    seed(db);
    insertDecision(db, "d1", "key-1", "stalled");
    expect(rowCount(db, "steward_decisions")).toBe(1);
  });

  test("a duplicate idempotency key is rejected", () => {
    const db = openDatabase(":memory:");
    seed(db);
    insertDecision(db, "d1", "same-key");
    expect(() => insertDecision(db, "d2", "same-key")).toThrow();
    expect(rowCount(db, "steward_decisions")).toBe(1);
  });

  test("paused is constrained to zero or one", () => {
    const db = openDatabase(":memory:");
    seed(db);
    expect(() =>
      db.query("INSERT INTO steward_state (workspace_id, paused, updated_at) VALUES ('ws', 2, ?)").run(NOW),
    ).toThrow();
  });

  test("one deferral per plan", () => {
    const db = openDatabase(":memory:");
    seed(db);
    insertDeferral(db, "pl");
    expect(() => insertDeferral(db, "pl")).toThrow();
    expect(rowCount(db, "steward_deferrals")).toBe(1);
  });

  test("deleting a workspace cascades its Steward state", () => {
    const db = openDatabase(":memory:");
    seed(db);
    db.query("INSERT INTO steward_state (workspace_id, updated_at) VALUES ('ws', ?)").run(NOW);
    insertDecision(db, "d1", "key-1");
    insertDeferral(db, "pl");

    db.query("DELETE FROM workspaces WHERE id = 'ws'").run();

    expect(rowCount(db, "steward_state")).toBe(0);
    expect(rowCount(db, "steward_decisions")).toBe(0);
    expect(rowCount(db, "steward_deferrals")).toBe(0);
    expect(rowCount(db, "plans")).toBe(0);
    expect(rowCount(db, "sessions")).toBe(0);
  });

  test("the progress columns exist for the dead-man switch", () => {
    const db = openDatabase(":memory:");
    expectContains(columnNames(db, "steward_state"), ["last_progress_at", "last_progress_plan_id"]);
  });
});
