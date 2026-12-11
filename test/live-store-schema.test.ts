import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate } from "#src/shared/db.ts";
import { MIGRATIONS } from "#src/shared/migrations.ts";
import { defaultDatabasePath } from "#src/shared/state-dir.ts";

const roots: string[] = [];
const SCRIPT = resolve(import.meta.dir, "..", "scripts", "live-store.ts");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hasTable(db: Database, name: string): boolean {
  const row = db
    .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row?.n === 1;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  const row = db
    .query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM pragma_table_info(?) WHERE name = ?")
    .get(table, column);
  return row?.n === 1;
}

function runLive(cwd: string, args: readonly string[]): { code: number; out: string; err: string } {
  const result = Bun.spawnSync(["bun", "run", SCRIPT, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env },
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

describe("the effect schema", () => {
  test("a fresh database has every table and column", () => {
    const db = new Database(":memory:");
    migrate(db, MIGRATIONS);
    for (const table of ["effect_leases", "repairs", "daemon_instances"]) {
      expect(hasTable(db, table)).toBe(true);
    }
    expect(hasColumn(db, "runs", "untracked_paths_json")).toBe(true);
    expect(hasColumn(db, "runs", "base_kind")).toBe(true);
    expect(hasColumn(db, "runs", "failure_kind")).toBe(true);
    expect(hasColumn(db, "plans", "outcome_json")).toBe(true);
    expect(hasColumn(db, "plans", "final_check_kind")).toBe(true);
    expect(hasColumn(db, "plans", "final_check_attempts")).toBe(true);
    expect(hasColumn(db, "plan_finish", "failure_kind")).toBe(true);
    expect(hasColumn(db, "plan_finish", "attempts")).toBe(true);
    expect(hasColumn(db, "sessions", "model_base")).toBe(true);
    expect(hasColumn(db, "sessions", "model_variant")).toBe(true);
    expect(hasColumn(db, "outbox", "next_retry_at")).toBe(true);
    expect(hasColumn(db, "outbox", "dead_letter_reason")).toBe(true);
    db.close();
  });

  test("an existing version-37 database upgrades and keeps its rows", () => {
    const db = new Database(":memory:");
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version <= 37),
    );
    db.query(
      "INSERT INTO outbox (id, topic, payload_json, status, attempts, available_at, created_at, updated_at) VALUES ('o1', 't', '{}', 'failed', 10, 1, 1, 1)",
    ).run();
    migrate(db, MIGRATIONS);
    expect(hasTable(db, "effect_leases")).toBe(true);
    expect(hasColumn(db, "outbox", "next_retry_at")).toBe(true);
    const row = db
      .query<{ status: string; attempts: number }, []>("SELECT status, attempts FROM outbox WHERE id = 'o1'")
      .get();
    expect(row).toEqual({ status: "failed", attempts: 10 });
    db.close();
  });

  test("migrating twice is idempotent", () => {
    const db = new Database(":memory:");
    migrate(db, MIGRATIONS);
    expect(() => migrate(db, MIGRATIONS)).not.toThrow();
    db.close();
  });
});

describe("scripts/live-store.ts", () => {
  function seed(): string {
    const root = mkdtempSync(join(tmpdir(), "live-store-"));
    roots.push(root);
    // The script reads the project's database from Conductor's state folder.
    const db = new Database(defaultDatabasePath(root), { create: true });
    migrate(db, MIGRATIONS);
    db.query(
      "INSERT INTO truth_events (id, event, hash, created_at, updated_at) VALUES ('e1', 'custom.event', 'h', ?, ?)",
    ).run(Date.now(), Date.now());
    db.close();
    writeFileSync(join(root, "conductor.json"), JSON.stringify({ policy: { requireDogfood: false } }));
    writeFileSync(join(root, "proof.txt"), "verdict: pass");
    mkdirSync(join(root, "proofs"));
    return root;
  }

  test("table and column pass on the live store and fail when absent", () => {
    const root = seed();
    expect(runLive(root, ["table", "effect_leases"]).code).toBe(0);
    expect(runLive(root, ["column", "runs", "untracked_paths_json"]).code).toBe(0);
    expect(runLive(root, ["table", "missing_table"]).code).toBe(1);
    expect(runLive(root, ["column", "runs", "missing_column"]).code).toBe(1);
  });

  test("count, scalar, file, dir, config and events read the live store", () => {
    const root = seed();
    expect(runLive(root, ["count", "plans", "0"]).code).toBe(0);
    expect(runLive(root, ["count", "plans", "1"]).code).toBe(1);
    expect(runLive(root, ["scalar", "select count(*) from plans", "0"]).code).toBe(0);
    expect(runLive(root, ["file", "proof.txt", "verdict: pass"]).code).toBe(0);
    expect(runLive(root, ["dir", "proofs"]).code).toBe(0);
    expect(runLive(root, ["config", "requireDogfood", "false"]).code).toBe(0);
    expect(runLive(root, ["config", "requireDogfood", "true"]).code).toBe(1);
    expect(runLive(root, ["event", "custom.event", "60000"]).code).toBe(0);
    expect(runLive(root, ["absent-event", "custom.event", "60000"]).code).toBe(1);
  });
});
