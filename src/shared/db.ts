import { Database } from "bun:sqlite";
import { chmodSync } from "node:fs";
import { MIGRATIONS, type Migration } from "#src/shared/migrations.ts";

export { MIGRATIONS, type Migration } from "#src/shared/migrations.ts";
export { Database };

export function openDatabase(
  path = ":memory:",
  options: { migrations?: Migration[]; synchronous?: "NORMAL" | "FULL" } = {},
): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  if (path !== ":memory:") {
    // Set before the first write: the files SQLite puts beside it get the same rights.
    chmodSync(path, 0o600);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`PRAGMA synchronous = ${options.synchronous ?? "NORMAL"};`);
  }
  migrate(db, options.migrations ?? MIGRATIONS);
  return db;
}

export function migrate(db: Database, migrations: Migration[] = MIGRATIONS): void {
  // A table rebuild (SQLite cannot alter a CHECK) needs foreign keys off while
  // the old table is dropped. Verify the graph before turning them back on.
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    migrateWithForeignKeysOff(db, migrations);
    const broken = db.query("PRAGMA foreign_key_check").all();
    if (broken.length > 0) {
      throw new Error(`migrations left ${broken.length} broken foreign keys`);
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

function migrateWithForeignKeysOff(db: Database, migrations: Migration[]): void {
  const hasTable = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  const applied = new Set<number>();
  if (hasTable) {
    for (const row of db.query<{ version: number }, []>("SELECT version FROM schema_migrations").all()) {
      applied.add(row.version);
    }
  }
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue;
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.query("INSERT INTO schema_migrations (version, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
        migration.version,
        migration.name,
        now,
        now,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

const txDepth = new WeakMap<Database, number>();

export function tx<T>(db: Database, fn: () => T): T {
  const depth = txDepth.get(db) ?? 0;
  if (depth > 0) {
    txDepth.set(db, depth + 1);
    try {
      return fn();
    } finally {
      txDepth.set(db, depth);
    }
  }
  db.exec("BEGIN IMMEDIATE");
  txDepth.set(db, 1);
  try {
    const outcome = fn();
    db.exec("COMMIT");
    return outcome;
  } catch (error) {
    // SQLite may have closed the transaction by itself.
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    txDepth.set(db, 0);
  }
}
