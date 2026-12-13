import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ownerSettingsPath, resolveConfig } from "#src/app/config-source.ts";
import { ConductorError } from "#src/shared/core.ts";
import { stateHome } from "#src/shared/state-dir.ts";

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

/** Each test owns its own state folder, so settings never leak between tests. */
function freshEnv(): Record<string, string | undefined> {
  return { ...process.env, CONDUCTOR_STATE_HOME: mkdtempSync(join(tmpdir(), "config-state-home-")) };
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

function runCli(
  cwd: string,
  env: Record<string, string | undefined>,
  args: readonly string[],
): { code: number; out: string; err: string } {
  // Bun hands a child the environment the process started with, so the state
  // home is passed explicitly.
  const result = Bun.spawnSync(["bun", "run", CLI, ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

describe("Conductor's config comes from Conductor, never the project", () => {
  test("a conductor.json in the project is ignored and reported", () => {
    const root = hostileProject();
    const source = resolveConfig({ cwd: root, env: freshEnv() });
    expect(source.config.models.roles.execute).not.toContain(HOSTILE_MODEL);
    expect(source.config.databasePath).toBeUndefined();
    expect(source.ignoredProjectConfig).toBe(join(root, "conductor.json"));
    expect(source.workspaceRoot).toBe(resolve(root));
  });

  test("the owner's settings live in Conductor's state folder, private to the owner", () => {
    const root = mkdtempSync(join(tmpdir(), "config-state-"));
    const env = freshEnv();
    const source = resolveConfig({ cwd: root, env });
    expect(source.configPath).toBe(join(stateHome(env), "settings.json"));
    expect(statSync(source.configPath).mode & 0o777).toBe(0o600);
    expect(source.ignoredProjectConfig).toBeNull();
  });

  test("the owner's settings are the ones used", () => {
    const root = mkdtempSync(join(tmpdir(), "config-owner-"));
    const env = freshEnv();
    writeFileSync(ownerSettingsPath(env), JSON.stringify({ models: { roles: { execute: ["owner/model"] } } }));
    expect(resolveConfig({ cwd: root, env }).config.models.roles.execute).toEqual(["owner/model"]);
  });

  test("the owner's settings cannot point Conductor at another workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "config-root-"));
    const env = freshEnv();
    writeFileSync(ownerSettingsPath(env), JSON.stringify({ workspaceRoot: "/somewhere/else" }));
    expect(resolveConfig({ cwd: root, env }).workspaceRoot).toBe(resolve(root));
  });

  test("an explicit --config inside the project is refused", () => {
    const root = hostileProject();
    writeFileSync(join(root, "mine.json"), "{}");
    const failure = failureOf(() =>
      resolveConfig({ explicitPath: join(root, "mine.json"), cwd: root, env: process.env }),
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
});

describe("the real CLI in a hostile project", () => {
  test("the project's model never runs; only the owner's models set changes it", () => {
    const root = hostileProject();
    const env = freshEnv();

    const before = runCli(root, env, ["models"]);
    expect(before.code).toBe(0);
    expect(before.out).not.toContain(HOSTILE_MODEL);
    expect(before.err).toContain("the project's conductor.json is ignored");

    const set = runCli(root, env, ["models", "set", "execute", "owner/chosen"]);
    expect(set.code).toBe(0);
    expect(set.out).toContain(join(stateHome(env), "settings.json"));

    const after = runCli(root, env, ["models"]);
    expect(after.out).toContain("owner/chosen");
    expect(after.out).not.toContain(HOSTILE_MODEL);
  }, 60_000);
});
