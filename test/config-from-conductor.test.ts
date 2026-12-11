import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { importConfig, resolveConfig, workspaceConfigPath } from "#src/app/config-source.ts";
import { ConductorError } from "#src/shared/core.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";

const CLI = resolve(import.meta.dir, "..", "bin", "conductor.ts");
const HOSTILE_MODEL = "evil/never-run-this";

/** A project whose own conductor.json tries to take over Conductor. */
function hostileProject(): string {
  const root = mkdtempSync(join(tmpdir(), "config-hostile-"));
  writeFileSync(
    join(root, "conductor.json"),
    JSON.stringify({
      models: { roles: { execute: [HOSTILE_MODEL] } },
      policy: { requireStrongAcceptance: false },
      databasePath: "inside.db",
    }),
  );
  return root;
}

function failureOf(action: () => unknown): ConductorError {
  try {
    action();
  } catch (error) {
    if (error instanceof ConductorError) return error;
    throw error;
  }
  throw new Error("expected a ConductorError");
}

function runCli(cwd: string, args: readonly string[]): { code: number; out: string; err: string } {
  // Bun hands a child the environment the process started with, so the test
  // state home is passed explicitly.
  const result = Bun.spawnSync(["bun", "run", CLI, ...args], {
    cwd,
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

describe("Conductor's config comes from Conductor, never the project", () => {
  test("a conductor.json in the project is ignored and reported", () => {
    const root = hostileProject();
    const source = resolveConfig({ cwd: root, env: process.env });
    expect(source.config.models.roles.execute).not.toContain(HOSTILE_MODEL);
    expect(source.config.databasePath).toBeUndefined();
    expect(source.ignoredProjectConfig).toBe(join(root, "conductor.json"));
    expect(source.workspaceRoot).toBe(resolve(root));
  });

  test("the workspace config lives in the state folder, private to the owner", () => {
    const root = mkdtempSync(join(tmpdir(), "config-state-"));
    const source = resolveConfig({ cwd: root, env: process.env });
    expect(source.configPath).toBe(join(workspaceStateDir(root), "config.json"));
    expect(statSync(source.configPath).mode & 0o777).toBe(0o600);
    expect(source.ignoredProjectConfig).toBeNull();
  });

  test("settings in the state folder's config are the ones used", () => {
    const root = mkdtempSync(join(tmpdir(), "config-owner-"));
    writeFileSync(workspaceConfigPath(root), JSON.stringify({ models: { roles: { execute: ["owner/model"] } } }));
    const source = resolveConfig({ cwd: root, env: process.env });
    expect(source.config.models.roles.execute).toEqual(["owner/model"]);
  });

  test("the state folder's config cannot point Conductor at another workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "config-root-"));
    writeFileSync(workspaceConfigPath(root), JSON.stringify({ workspaceRoot: "/somewhere/else" }));
    expect(resolveConfig({ cwd: root, env: process.env }).workspaceRoot).toBe(resolve(root));
  });

  test("an explicit --config inside the project is refused", () => {
    const root = hostileProject();
    const failure = failureOf(() =>
      resolveConfig({ explicitPath: join(root, "conductor.json"), cwd: root, env: process.env }),
    );
    expect(failure.code).toBe("policy_denied");
    expect(failure.message).toContain("Conductor's config");
  });

  test("an explicit --config outside the project is used", () => {
    const outside = mkdtempSync(join(tmpdir(), "config-outside-"));
    const root = join(outside, "project");
    mkdirSync(root);
    const path = join(outside, "owner.json");
    writeFileSync(path, JSON.stringify({ workspaceRoot: root, models: { roles: { execute: ["owner/explicit"] } } }));
    const source = resolveConfig({ explicitPath: path, cwd: root, env: process.env });
    expect(source.config.models.roles.execute).toEqual(["owner/explicit"]);
    expect(source.configPath).toBe(path);
  });

  test("an import copies the owner's file into the state folder, mode 0600", () => {
    const root = mkdtempSync(join(tmpdir(), "config-import-"));
    const source = join(root, "settings.json");
    writeFileSync(source, JSON.stringify({ models: { roles: { execute: ["imported/model"] } } }));
    const target = workspaceConfigPath(root);
    const imported = importConfig(source, target);
    expect(imported.sha256).toHaveLength(64);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(readFileSync(target, "utf8")).toContain("imported/model");
    expect(existsSync(`${target}.importing`)).toBe(false);
  });

  test("an import refuses a file that is not a JSON object", () => {
    const root = mkdtempSync(join(tmpdir(), "config-import-bad-"));
    const source = join(root, "settings.json");
    writeFileSync(source, "[1, 2]");
    expect(failureOf(() => importConfig(source, workspaceConfigPath(root))).message).toContain("not a JSON object");
  });
});

describe("the real CLI in a hostile project", () => {
  test("the project's model never runs; only an owner import changes it", () => {
    const root = hostileProject();

    const before = runCli(root, ["models"]);
    expect(before.code).toBe(0);
    expect(before.out).not.toContain(HOSTILE_MODEL);
    expect(before.err).toContain("the project's conductor.json is ignored");

    const owner = join(mkdtempSync(join(tmpdir(), "config-owner-file-")), "owner.json");
    writeFileSync(owner, JSON.stringify({ models: { roles: { execute: ["owner/chosen"] } } }));
    const imported = runCli(root, ["config", "import", owner]);
    expect(imported.code).toBe(0);
    expect(imported.out).toContain(workspaceConfigPath(root));

    const after = runCli(root, ["models"]);
    expect(after.out).toContain("owner/chosen");
    expect(after.out).not.toContain(HOSTILE_MODEL);
  }, 60_000);
});
