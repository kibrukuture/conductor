import { Database } from "bun:sqlite";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConductorError } from "#src/shared/core.ts";
import { legacyStateDir, workspaceStateDir } from "#src/shared/state-dir.ts";

/** What a migration moved, for the audit row the daemon writes once it is open. */
export interface StateMigration {
  readonly moved: readonly string[];
  readonly from: string;
  readonly to: string;
}

// Tables whose row counts must survive the copy unchanged.
const CHECKED_TABLES = ["plans", "steps", "runs", "audit_log"] as const;

function isLive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function tableCount(db: Database, table: string): number | null {
  const tableRow = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (!tableRow) return null;
  const counted = db.query(`SELECT COUNT(*) AS n FROM "${table}"`).get();
  return typeof counted === "object" && counted !== null && "n" in counted && typeof counted.n === "number"
    ? counted.n
    : null;
}

/**
 * Copies the legacy database with VACUUM INTO (a consistent snapshot that
 * includes the WAL), proves the copy is whole, and only then removes the
 * original. A failed check leaves the original untouched.
 */
function moveDatabase(source: string, target: string): void {
  const stagedPath = `${target}.migrating`;
  rmSync(stagedPath, { force: true });
  const sourceDb = new Database(source);
  try {
    sourceDb.run(`VACUUM INTO '${stagedPath.replaceAll("'", "''")}'`);
    const copyDb = new Database(stagedPath, { readonly: true });
    try {
      const integrity = copyDb.query("PRAGMA integrity_check").get();
      const hasIntegrity =
        typeof integrity === "object" &&
        integrity !== null &&
        "integrity_check" in integrity &&
        integrity.integrity_check === "ok";
      if (!hasIntegrity)
        throw new ConductorError("internal", `the migrated database at ${stagedPath} failed integrity_check`);
      for (const table of CHECKED_TABLES) {
        if (tableCount(sourceDb, table) !== tableCount(copyDb, table)) {
          throw new ConductorError("internal", `the migrated database lost rows in ${table}`);
        }
      }
    } finally {
      copyDb.close();
    }
  } catch (error) {
    rmSync(stagedPath, { force: true });
    throw error;
  } finally {
    sourceDb.close();
  }
  renameSync(stagedPath, target);
  chmodSync(target, 0o600);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${source}${suffix}`, { force: true });
}

function moveFile(source: string, target: string): boolean {
  if (!existsSync(source)) return false;
  if (!existsSync(target)) writeFileSync(target, readFileSync(source), { mode: 0o600 });
  rmSync(source, { force: true });
  return true;
}

/**
 * Moves a workspace's state out of `<workspace>/.conductor/` into its own
 * state folder: the database (when it is the default one), the HTTP token and
 * the kill switch. A daemon still running from the old location must be
 * stopped first; moving its database under it would lose its writes.
 */
export function migrateLegacyState(
  workspaceRoot: string,
  options: { readonly databasePath: string; readonly isDefaultDatabase: boolean },
): StateMigration {
  const legacyPath = legacyStateDir(workspaceRoot);
  const target = workspaceStateDir(workspaceRoot);
  const movedNames: string[] = [];
  const lockPath = join(legacyPath, "daemon.lock");
  if (existsSync(lockPath)) {
    const pid = Number(readFileSync(lockPath, "utf8").trim());
    if (isLive(pid)) {
      throw new ConductorError(
        "conflict",
        `a conductor daemon (pid ${pid}) is still running with state in ${legacyPath}; stop it before starting this version`,
      );
    }
    rmSync(lockPath, { force: true });
    movedNames.push("daemon.lock (stale, removed)");
  }
  const legacyDatabase = join(legacyPath, "conductor.db");
  if (options.isDefaultDatabase && existsSync(legacyDatabase) && !existsSync(options.databasePath)) {
    if (dirname(options.databasePath) !== target) {
      throw new ConductorError("internal", `the default database ${options.databasePath} is not in ${target}`);
    }
    moveDatabase(legacyDatabase, options.databasePath);
    movedNames.push("conductor.db");
  }
  if (moveFile(join(legacyPath, "token"), join(target, "token"))) movedNames.push("token");
  if (moveFile(join(legacyPath, "KILL"), join(target, "KILL"))) movedNames.push("KILL");
  return { moved: movedNames, from: legacyPath, to: target };
}
