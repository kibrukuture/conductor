import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCodeProgram } from "#src/runtime/program/opencode-program.ts";
import { sandboxProfile } from "#src/runtime/program/sandbox-profile.ts";
import type { RuntimeEvent } from "#src/runtime/runtime.ts";
import { readOwnerSettings } from "#src/shared/config.ts";
import { ConductorError, mustExist } from "#src/shared/core.ts";

const rootDirs: string[] = [];

afterEach(() => {
  for (const dir of rootDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PROVIDER = { id: "local", baseUrl: "http://127.0.0.1:9/v1", contextLimit: 1000, outputLimit: 100 };

/** A stand-in for OpenCode: a shell script that writes what the real program writes. The sandbox has its own proof. */
function programOf(script: string, options: { limitMs?: number } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-program-")));
  rootDirs.push(root);
  const projectPath = join(root, "project");
  const worktree = join(projectPath, "worktree");
  mkdirSync(worktree, { recursive: true });
  const bin = join(root, "opencode");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  const build = () =>
    new OpenCodeProgram({
      settings: () => ({ bin, model: "local/small", provider: PROVIDER }),
      projectPath,
      stateDir: join(root, "state"),
      limitMs: options.limitMs ?? 20_000,
      wrapCommand: (_profilePath, args) => [...args],
    });
  return { root, projectPath, worktree, build, program: build() };
}

async function eventOf(program: OpenCodeProgram, sessionId: string, runId: string): Promise<RuntimeEvent> {
  for (let i = 0; i < 400; i += 1) {
    const [event] = await program.poll([{ sessionId, runId }]);
    if (event) return event;
    await Bun.sleep(25);
  }
  throw new Error(`run ${runId} never ended`);
}

const WORKSPACE = { id: "w", rootPath: "/unused" };
const say = (text: string, id = "m1") => `echo '${JSON.stringify({ type: "text", part: { messageID: id, text } })}'`;

describe("the agent program", () => {
  test("a run gets the prompt, the worktree and only the settings Conductor gives it", async () => {
    const { program, worktree, root } = programOf(
      `cat > seen-prompt; pwd > seen-cwd; env | cut -d= -f1 | sort > seen-env; echo "$@" > seen-args; ${say("done")}`,
    );
    const { id } = await program.createSession(WORKSPACE);
    await program.sendPrompt(id, "build it", { idempotencyKey: "run1", worktree });
    const event = await eventOf(program, id, "run1");
    expect(event.type).toBe("turn_completed");
    expect(event.payload["summary"]).toBe("done");
    expect(event.payload["idempotencyKey"]).toBe("run1");
    const read = (name: string) => readFileSync(join(worktree, name), "utf8").trim();
    expect(read("seen-prompt")).toBe("build it");
    expect(read("seen-cwd")).toBe(worktree);
    expect(read("seen-args")).toContain(`--standalone --format json --auto --model local/small --session ses_run1`);
    const names = read("seen-env")
      .split("\n")
      .filter((name) => !["_", "SHLVL", "PWD", "OLDPWD"].includes(name));
    expect(names).toEqual([
      "GIT_OPTIONAL_LOCKS",
      "GIT_TERMINAL_PROMPT",
      "HOME",
      "LANG",
      "OPENCODE_CONFIG",
      "OPENCODE_DISABLE_AUTOUPDATE",
      "OPENCODE_DISABLE_CLAUDE_CODE",
      "OPENCODE_DISABLE_PROJECT_CONFIG",
      "PATH",
      "TMPDIR",
    ]);
    const config: unknown = JSON.parse(readFileSync(join(root, "state", "config", `${id}.json`), "utf8"));
    expect(config).toMatchObject({ model: "local/small", providers: { local: { models: { small: {} } } } });
    expect(config).not.toHaveProperty("mcp");
    expect(config).not.toHaveProperty("plugin");
  });

  test("a second try in a new folder does not continue the session of the first folder", async () => {
    const { program, worktree, projectPath } = programOf(`echo "$@" > seen-args; ${say("done")}`);
    const { id } = await program.createSession(WORKSPACE);
    await program.sendPrompt(id, "x", { idempotencyKey: "run1", worktree });
    await eventOf(program, id, "run1");
    rmSync(worktree, { recursive: true });
    const secondPath = join(projectPath, "second");
    mkdirSync(secondPath);
    await program.sendPrompt(id, "x", { idempotencyKey: "run2", worktree: secondPath });
    expect((await eventOf(program, id, "run2")).type).toBe("turn_completed");
    expect(readFileSync(join(secondPath, "seen-args"), "utf8")).toContain("--session ses_run2");
  });

  test("the reply is the last message in full, not the ones before it", async () => {
    const { program } = programOf(`${say("working", "m1")}; ${say("part one", "m2")}; ${say("part two", "m2")}`);
    const { id } = await program.createSession(WORKSPACE);
    await program.sendPrompt(id, "x", { idempotencyKey: "run1" });
    expect((await eventOf(program, id, "run1")).payload["summary"]).toBe("part one\npart two");
  });

  test("a failure carries the program's own words and does not count against the work", async () => {
    const line = JSON.stringify({ type: "error", error: { type: "provider.no-route", message: "Model unavailable" } });
    const { program } = programOf(`echo '${line}'; exit 1`);
    const { id } = await program.createSession(WORKSPACE);
    await program.sendPrompt(id, "x", { idempotencyKey: "run1" });
    const event = await eventOf(program, id, "run1");
    expect(event.type).toBe("run_failed");
    expect(event.payload["error"]).toBe("provider.no-route: Model unavailable");
    expect(event.payload["runtimeFailure"]).toBe("turn_broken");
  });

  test("a clean exit with no reply is a failure", async () => {
    const { program } = programOf("echo broken >&2");
    const { id } = await program.createSession(WORKSPACE);
    await program.sendPrompt(id, "x", { idempotencyKey: "run1" });
    const event = await eventOf(program, id, "run1");
    expect(event.type).toBe("run_failed");
    expect(event.payload["error"]).toContain("broken");
  });

  test("a restarted Conductor follows the run that is still going, and does not send it twice", async () => {
    const { build, program, worktree } = programOf(
      `echo x >> count; while [ ! -f go ]; do sleep 0.05; done; ${say("finished")}`,
    );
    const { id } = await program.createSession(WORKSPACE);
    await program.sendPrompt(id, "x", { idempotencyKey: "run1", worktree });
    const restarted = build();
    expect((await restarted.getSession(id)).status).toBe("busy");
    expect(await restarted.poll([{ sessionId: id, runId: "run1" }])).toEqual([]);
    const again = await restarted.sendPrompt(id, "x", { idempotencyKey: "run1", worktree });
    expect(again.deduplicated).toBe(true);
    writeFileSync(join(worktree, "go"), "");
    expect((await eventOf(restarted, id, "run1")).payload["summary"]).toBe("finished");
    expect(readFileSync(join(worktree, "count"), "utf8")).toBe("x\n");
    expect((await restarted.getSession(id)).status).toBe("idle");
  });

  test("a stop ends the program and everything it started", async () => {
    const { program, worktree } = programOf("sleep 60 & echo $! > child; wait");
    const { id } = await program.createSession(WORKSPACE);
    await program.sendPrompt(id, "x", { idempotencyKey: "run1", worktree });
    const childPath = join(worktree, "child");
    for (let i = 0; i < 200 && !existsSync(childPath); i += 1) await Bun.sleep(25);
    const childPid = Number(readFileSync(childPath, "utf8"));
    await program.interrupt(id);
    expect((await eventOf(program, id, "run1")).payload["error"]).toContain("without an exit code");
    for (let i = 0; i < 100 && Bun.spawnSync(["kill", "-0", String(childPid)]).exitCode === 0; i += 1)
      await Bun.sleep(25);
    expect(Bun.spawnSync(["kill", "-0", String(childPid)]).exitCode).not.toBe(0);
  });

  test("a run ends at its time limit even when nobody watches", async () => {
    const { program } = programOf("exec sleep 30", { limitMs: 1000 });
    const { id } = await program.createSession(WORKSPACE);
    await program.sendPrompt(id, "x", { idempotencyKey: "run1" });
    expect((await eventOf(program, id, "run1")).type).toBe("run_failed");
  });

  test("an unknown session is not found, and an id is never a path", async () => {
    const { program } = programOf(say("x"));
    for (const id of ["ses_gone", "../../etc"]) {
      const failure = await program.getSession(id).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(ConductorError);
    }
  });
});

describe("the sandbox profile", () => {
  const spec = {
    closeInstructionsIn: ["/p"],
    readPaths: ["/p"],
    writePaths: ["/p/w", "/h"],
    keptPaths: ["/p/.git"],
    closeKeysIn: [],
    closedPorts: [7717, 443],
  };

  test("closes the owner's folders before it opens the run's own", () => {
    const profile = sandboxProfile(spec);
    const closedAt = profile.indexOf('(deny file-read* (subpath "/Users")');
    const openedAt = profile.indexOf('(allow file-read* (subpath "/p") (subpath "/p/w") (subpath "/h"))');
    expect(closedAt).toBeGreaterThan(0);
    expect(openedAt).toBeGreaterThan(closedAt);
    expect(profile.indexOf('(deny file-write* (subpath "/p/.git"))')).toBeGreaterThan(
      profile.indexOf('(allow file-write* (subpath "/p/w")'),
    );
  });

  test("closes a local port everywhere, and a web port on this machine only", () => {
    expect(sandboxProfile(spec)).toContain('(deny network-outbound (remote ip "*:7717"))');
    expect(sandboxProfile(spec)).toContain('(deny network-outbound (remote ip "localhost:443"))');
  });

  test("a path cannot add a rule", () => {
    expect(() => sandboxProfile({ ...spec, readPaths: ['/p") (allow file-write* (subpath "/'] })).toThrow(
      ConductorError,
    );
  });
});

describe("the agent settings", () => {
  const opencode = { bin: "opencode", model: "local/small", provider: PROVIDER };

  test("are read from Conductor's config", () => {
    const config = readOwnerSettings({ runtime: { id: "opencode", opencode } });
    expect(mustExist(config.runtime.opencode, "settings").model).toBe("local/small");
  });

  test("refuse a model of another provider", () => {
    const wrong = { ...opencode, model: "cloud/large" };
    expect(() => readOwnerSettings({ runtime: { id: "opencode", opencode: wrong } })).toThrow(
      "the model must belong to the provider",
    );
  });
});
