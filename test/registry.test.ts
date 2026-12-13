import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertSession } from "#src/capabilities/sessions/index.ts";
import { listWorkspaces } from "#src/engine/domain.ts";
import { openRegistry } from "#src/engine/registry.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { errorOf } from "#test/checked-reads.ts";

function config(dir: string): ConductorConfig {
  return {
    ...DEFAULT_CONFIG,
    workspaceRoot: join(dir, "project"),
    databasePath: join(dir, "default.db"),
    databases: { alpha: join(dir, "alpha.db"), beta: join(dir, "beta.db") },
  };
}

describe("named database registry", () => {
  test("opens the default and every named database", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-registry-"));
    const registry = openRegistry(config(dir));
    expect(registry.names()).toEqual(["alpha", "beta", "default"]);
    expect(registry.has("alpha")).toBe(true);
    registry.closeAll();
  });

  test("databases are isolated from each other", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-registry-"));
    const registry = openRegistry(config(dir));
    const alpha = registry.get("alpha");
    const beta = registry.get("beta");
    const wsA = mustExist(
      alpha.registerWorkspace({ name: "A", rootPath: "/tmp/a" }),
      "alpha.registerWorkspace({ name:  A , rootPath:  /t",
    );
    const wsB = mustExist(
      beta.registerWorkspace({ name: "B", rootPath: "/tmp/b" }),
      "beta.registerWorkspace({ name:  B , rootPath:  /tm",
    );
    expect(listWorkspaces(alpha.db).map((w) => w.id)).toEqual([wsA.id]);
    expect(listWorkspaces(beta.db).map((w) => w.id)).toEqual([wsB.id]);
    upsertSession(alpha.db, { workspaceId: wsA.id, runtime: "opencode", runtimeSessionId: "rt-a", now: 1 });
    expect(
      mustExistRow(checkedRow(countRowSchema, alpha.db.query("SELECT COUNT(*) AS n FROM sessions").get()), "row").n,
    ).toBe(1);
    expect(
      mustExistRow(checkedRow(countRowSchema, beta.db.query("SELECT COUNT(*) AS n FROM sessions").get()), "row").n,
    ).toBe(0);
    registry.closeAll();
  });

  test("an unknown name is a typed not_found error", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-registry-"));
    const registry = openRegistry(config(dir));
    try {
      registry.get("nope");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConductorError);
      expect(errorOf(error).code).toBe("not_found");
    }
    registry.closeAll();
  });

  test("closeAll closes every conductor", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-registry-"));
    const registry = openRegistry(config(dir));
    const alpha = registry.get("alpha");
    registry.closeAll();
    expect(registry.names()).toEqual([]);
    expect(() => alpha.db.query("SELECT 1").get()).toThrow();
  });

  test("reopening the same paths sees earlier writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-registry-"));
    const first = openRegistry(config(dir));
    first.get("alpha").registerWorkspace({ name: "A", rootPath: "/tmp/a" });
    first.closeAll();
    const second = openRegistry(config(dir));
    expect(listWorkspaces(second.get("alpha").db).length).toBe(1);
    expect(listWorkspaces(second.get("beta").db).length).toBe(0);
    second.closeAll();
  });

  test("the CLI selects a named database with --database", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-registry-"));
    const path = join(dir, "conductor.json");
    writeFileSync(path, JSON.stringify({ workspaceRoot: config(dir).workspaceRoot, databases: config(dir).databases }));
    const cli = join(process.cwd(), "bin", "conductor.ts");
    const good = Bun.spawnSync(["bun", "run", cli, "models", "--database", "alpha", "--config", path], {
      env: { ...process.env },
    });
    expect(good.exitCode).toBe(0);
    expect(good.stdout.toString()).toContain("roles");

    const bad = Bun.spawnSync(["bun", "run", cli, "models", "--database", "nope", "--config", path], {
      stderr: "pipe",
      env: { ...process.env },
    });
    expect(bad.exitCode).not.toBe(0);
  });
});
