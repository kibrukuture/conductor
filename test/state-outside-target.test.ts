import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAcceptance } from "#src/agent/verify.ts";
import { resolveHttpToken } from "#src/app/cli/setup.ts";
import { openRegistry } from "#src/engine/registry.ts";
import { migrateLegacyState } from "#src/engine/state-migration.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import {
  assertOutsideWorkspace,
  defaultDatabasePath,
  isInside,
  stateHome,
  workspaceKey,
  workspaceStateDir,
} from "#src/shared/state-dir.ts";
import { daemonLockPath, selfCheck } from "#src/telemetry/selfcheck.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

// LOCK-1a: nothing Conductor trusts lives in the project the agent works in.

function failureOf(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
}

function project(): string {
  return mkdtempSync(join(tmpdir(), "conductor-target-"));
}

function legacyDatabase(root: string, plans: number): string {
  mkdirSync(join(root, ".conductor"), { recursive: true });
  const path = join(root, ".conductor", "conductor.db");
  const db = openDatabase(path);
  for (let index = 0; index < plans; index += 1) {
    db.query(
      "INSERT INTO audit_log (id, actor, action, entity_type, entity_id, at, created_at, updated_at) VALUES (?, 'old', 'legacy.row', 'x', 'x', 1, 1, 1)",
    ).run(`row-${index}`);
  }
  db.close();
  return path;
}

function auditRows(path: string, action: string): number {
  const db = openDatabase(path);
  try {
    return (
      checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action))?.n ?? 0
    );
  } finally {
    db.close();
  }
}

describe("the state folder", () => {
  test("is outside the workspace, private, and stable for the same project", () => {
    const root = project();
    const dir = workspaceStateDir(root);
    expect(isInside(root, dir)).toBe(false);
    expect(dir.startsWith(stateHome())).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(workspaceStateDir(root)).toBe(dir);
    expect(workspaceKey(root)).not.toBe(workspaceKey(project()));
    expect(defaultDatabasePath(root)).toBe(join(dir, "conductor.db"));
  });

  test("refuses a state home inside the workspace, even through a symlink", () => {
    const root = project();
    const link = join(mkdtempSync(join(tmpdir(), "conductor-link-")), "alias");
    symlinkSync(root, link);
    expect(() => workspaceStateDir(root, { CONDUCTOR_STATE_HOME: join(link, "state") })).toThrow(ConductorError);
    expect(() => assertOutsideWorkspace(root, join(root, "not-yet", "conductor.db"), "the database")).toThrow(
      /inside the workspace/,
    );
    expect(() => assertOutsideWorkspace(root, ":memory:", "the database")).not.toThrow();
  });
});

describe("the registry", () => {
  test("refuses a database inside the project it drives", () => {
    const root = project();
    const failure = failureOf(() =>
      openRegistry({ ...DEFAULT_CONFIG, databasePath: join(root, "db.sqlite") }, { workspaceRoot: root }),
    );
    expect(failure).toContain("inside the workspace");
  });

  test("puts the default database in the state folder, never in the project", () => {
    const root = project();
    const registry = openRegistry(DEFAULT_CONFIG, { workspaceRoot: root, runtime: new FakeRuntime() });
    registry.closeAll();
    expect(existsSync(defaultDatabasePath(root))).toBe(true);
    expect(existsSync(join(root, ".conductor", "conductor.db"))).toBe(false);
  });
});

describe("migrating a project's old .conductor state", () => {
  test("the old default path, passed explicitly by older setups, is migrated, not opened in place", () => {
    const root = project();
    const legacy = legacyDatabase(root, 2);
    const registry = openRegistry(
      { ...DEFAULT_CONFIG, databasePath: legacy },
      { workspaceRoot: root, runtime: new FakeRuntime() },
    );
    registry.closeAll();
    expect(existsSync(legacy)).toBe(false);
    expect(auditRows(defaultDatabasePath(root), "legacy.row")).toBe(2);
  });

  test("moves the database whole, then the token and kill switch, and audits it", () => {
    const root = project();
    const legacy = legacyDatabase(root, 3);
    writeFileSync(join(root, ".conductor", "token"), "old-token");
    writeFileSync(join(root, ".conductor", "KILL"), "stopped by owner");

    const registry = openRegistry(DEFAULT_CONFIG, { workspaceRoot: root, runtime: new FakeRuntime() });
    const conductor = registry.get("default");
    // A stopped daemon stays stopped across the move.
    expect(conductor?.isKilled()).toBe(true);
    registry.closeAll();

    const target = defaultDatabasePath(root);
    expect(auditRows(target, "legacy.row")).toBe(3);
    expect(auditRows(target, "state.migrated")).toBe(1);
    for (const name of ["conductor.db", "conductor.db-wal", "conductor.db-shm", "token", "KILL"]) {
      expect(existsSync(join(root, ".conductor", name))).toBe(false);
    }
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(join(workspaceStateDir(root), "token"), "utf8")).toBe("old-token");
    expect(resolveHttpToken(root, DEFAULT_CONFIG)).toBe("old-token");
  });

  test("refuses while a daemon still runs from the old location, and moves nothing", () => {
    const root = project();
    const legacy = legacyDatabase(root, 1);
    const sleeper = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
    try {
      writeFileSync(join(root, ".conductor", "daemon.lock"), String(sleeper.pid));
      const failure = failureOf(() =>
        migrateLegacyState(root, { databasePath: defaultDatabasePath(root), isDefaultDatabase: true }),
      );
      expect(failure).toContain("still running");
      expect(existsSync(legacy)).toBe(true);
      expect(existsSync(defaultDatabasePath(root))).toBe(false);
    } finally {
      sleeper.kill();
    }
  });
});

describe("what the agent can no longer reach", () => {
  test("the kill switch: deleting a file in the project does not resume a stopped daemon", () => {
    const ctx = makeCtx();
    ctx.conductor.stop("owner stop");
    expect(existsSync(join(ctx.root, ".conductor", "KILL"))).toBe(false);
    expect(ctx.conductor.isKilled()).toBe(true);
    ctx.conductor.resume();
    expect(ctx.conductor.isKilled()).toBe(false);
  });

  test("the daemon lock and the token are in the state folder", () => {
    const root = project();
    expect(isInside(root, daemonLockPath(root))).toBe(false);
    resolveHttpToken(root, DEFAULT_CONFIG);
    expect(existsSync(join(root, ".conductor", "token"))).toBe(false);
  });

  test("a SQL criterion never reads a database planted in the project", async () => {
    const root = project();
    mkdirSync(join(root, ".conductor"), { recursive: true });
    const planted = openDatabase(join(root, ".conductor", "conductor.db"));
    planted.query("CREATE TABLE forged (n INTEGER)").run();
    planted.query("INSERT INTO forged (n) VALUES (1)").run();
    planted.close();

    const result = await runAcceptance([{ kind: "sql", query: "SELECT COUNT(*) AS n FROM forged", expected: 1 }], {
      workspaceRoot: root,
    });
    expect(result.hasPassed).toBe(false);
  });

  test("state left in the project is reported by the self check, never deleted", () => {
    const ctx = makeCtx();
    mkdirSync(join(ctx.root, ".conductor"), { recursive: true });
    writeFileSync(join(ctx.root, ".conductor", "token"), "stale");
    const check = selfCheck(ctx.conductor, { fix: true }).find((entry) => entry.name === "state in project");
    expect(check?.status).toBe("blocked");
    expect(existsSync(join(ctx.root, ".conductor", "token"))).toBe(true);
  });

  test("a workspace that contains Conductor's database cannot be registered", () => {
    const outer = project();
    const db = openDatabase(join(outer, "conductor.db"));
    const ctx = makeCtx({ db });
    const failure = failureOf(() => ctx.conductor.registerWorkspace({ name: "outer", rootPath: outer }));
    expect(failure).toContain("inside the workspace");
  });
});
