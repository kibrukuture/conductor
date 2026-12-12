import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { asRecord } from "#src/shared/core.ts";
import { defaultDatabasePath } from "#src/shared/state-dir.ts";

/**
 * Read-only live acceptance. Every plan whose outcome is a row, a column, a
 * file or an event proves it here against the live store, not a fixture.
 *
 *   bun run scripts/live-store.ts table <name>
 *   bun run scripts/live-store.ts column <table> <column>
 *   bun run scripts/live-store.ts count <table> <n> [where]
 *   bun run scripts/live-store.ts scalar "<select>" <expected>
 *   bun run scripts/live-store.ts file <path> [contains]
 *   bun run scripts/live-store.ts dir <path>
 *   bun run scripts/live-store.ts config <key> <jsonValue>
 *   bun run scripts/live-store.ts event <name> <sinceMs>
 *   bun run scripts/live-store.ts absent-event <name> <sinceMs>
 */

const DATABASE = defaultDatabasePath(process.cwd());
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function fail(message: string): never {
  console.error(`live check failed: ${message}`);
  process.exit(1);
}

function openReadOnly(): Database {
  if (!existsSync(DATABASE)) fail(`database ${DATABASE} does not exist`);
  return new Database(DATABASE, { readonly: true });
}

function requireIdentifier(identifier: string | undefined, label: string): string {
  if (!identifier || !IDENTIFIER.test(identifier))
    fail(`${label} is not a plain identifier: ${identifier ?? "(missing)"}`);
  return identifier;
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row?.n === 1;
}

function searchConfig(value: unknown, key: string): unknown {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = searchConfig(entry, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const asserted = asRecord(value);
  if (asserted) {
    if (key in asserted) return asserted[key];
    for (const entry of Object.values(asserted)) {
      const found = searchConfig(entry, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function main(argv: readonly string[]): void {
  const [command, ...args] = argv;
  if (!command) fail("no command");
  if (command === "table") {
    const name = requireIdentifier(args[0], "table");
    const db = openReadOnly();
    if (!tableExists(db, name)) fail(`table ${name} is missing`);
    return;
  }
  if (command === "column") {
    const table = requireIdentifier(args[0], "table");
    const column = requireIdentifier(args[1], "column");
    const db = openReadOnly();
    if (!tableExists(db, table)) fail(`table ${table} is missing`);
    const row = db
      .query<{ n: number }, [string, string]>("SELECT COUNT(*) AS n FROM pragma_table_info(?) WHERE name = ?")
      .get(table, column);
    if (row?.n !== 1) fail(`column ${table}.${column} is missing`);
    return;
  }
  if (command === "count") {
    const table = requireIdentifier(args[0], "table");
    const expected = Number(args[1]);
    if (!Number.isInteger(expected)) fail(`count expects an integer, got ${args[1] ?? "(missing)"}`);
    const where = args[2];
    if (where && /;|--|\/\*/.test(where)) fail("count where must be a single expression");
    const db = openReadOnly();
    if (!tableExists(db, table)) fail(`table ${table} is missing`);
    const sql = where ? `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}` : `SELECT COUNT(*) AS n FROM ${table}`;
    const row = db.query<{ n: number }, []>(sql).get();
    if (row?.n !== expected) fail(`${table} count is ${row?.n ?? "missing"}, expected ${expected}`);
    return;
  }
  if (command === "scalar") {
    const sql = args[0] ?? "";
    const expected = args[1];
    if (!/^\s*select\b/i.test(sql) || /;/.test(sql)) fail("scalar takes one SELECT without a semicolon");
    if (expected === undefined) fail("scalar needs an expected value");
    const db = openReadOnly();
    const row = db.query<Record<string, unknown>, []>(sql).get();
    const firstCell = row === null ? null : Object.values(row)[0];
    if (String(firstCell) !== expected) fail(`scalar is ${String(firstCell)}, expected ${expected}`);
    return;
  }
  if (command === "file") {
    const path = args[0];
    if (!path) fail("file needs a path");
    if (!existsSync(path) || !statSync(path).isFile()) fail(`file ${path} is missing`);
    const contains = args[1];
    if (contains !== undefined && !readFileSync(path, "utf8").includes(contains)) {
      fail(`file ${path} does not contain ${JSON.stringify(contains)}`);
    }
    return;
  }
  if (command === "dir") {
    const path = args[0];
    if (!path) fail("dir needs a path");
    if (!existsSync(path) || !statSync(path).isDirectory()) fail(`directory ${path} is missing`);
    return;
  }
  if (command === "config") {
    const key = args[0];
    const expected = args[1];
    if (!key || expected === undefined) fail("config needs a key and a JSON value");
    if (!existsSync("conductor.json")) fail("conductor.json is missing");
    const parsed: unknown = JSON.parse(readFileSync("conductor.json", "utf8"));
    const found = searchConfig(parsed, key);
    if (found === undefined) fail(`config ${key} is absent`);
    const actual = JSON.stringify(found);
    const wanted = JSON.stringify(JSON.parse(expected));
    if (actual !== wanted) fail(`config ${key} is ${actual}, expected ${wanted}`);
    return;
  }
  if (command === "event" || command === "absent-event") {
    const name = args[0];
    const sinceMs = Number(args[1]);
    if (!name) fail("event needs a name");
    if (!Number.isFinite(sinceMs)) fail(`event needs a sinceMs, got ${args[1] ?? "(missing)"}`);
    const db = openReadOnly();
    const row = db
      .query<{ n: number }, [string, number]>(
        "SELECT COUNT(*) AS n FROM truth_events WHERE event = ? AND created_at >= ?",
      )
      .get(name, Date.now() - sinceMs);
    if (command === "event" && (row?.n ?? 0) < 1) fail(`event ${name} is absent in the last ${sinceMs} ms`);
    if (command === "absent-event" && (row?.n ?? 0) !== 0) {
      fail(`event ${name} is present ${row?.n ?? 0} times in the last ${sinceMs} ms`);
    }
    return;
  }
  fail(`unknown command ${command}`);
}

main(process.argv.slice(2));
