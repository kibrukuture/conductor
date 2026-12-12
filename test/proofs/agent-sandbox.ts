import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OpenCodeProgram } from "#src/runtime/program/opencode-program.ts";

/**
 * Proof that the sandbox really closes what it must. A probe script takes the
 * place of OpenCode and tries each door. The same script also runs outside the
 * sandbox, so a probe that could never succeed is not counted as blocked.
 */

const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-sandbox-")));
const projectPath = join(root, "project");
const worktree = join(projectPath, "worktree");
const secretPath = join(homedir(), `.conductor-sandbox-probe-${process.pid}`);
let server: ReturnType<typeof Bun.serve>;
let socketServer: ReturnType<typeof Bun.serve>;
const results: Record<"open" | "sandboxed", Record<string, string>> = { open: {}, sandboxed: {} };

/** Doors that must be closed inside, and open outside. */
function closedProbes(): Record<string, string> {
  return {
    "a file in the home folder": `cat "${secretPath}"`,
    "the home folder's list": `ls "${homedir()}"`,
    "Conductor's own state": `cat "${join(root, "state", "secret")}"`,
    "another temporary folder": `cat "${join(root, "other")}"`,
    "writing next to the worktree": `touch "${join(root, "written")}"`,
    "writing the project outside the worktree": `touch "${join(projectPath, "written")}"`,
    "planting a git hook": `touch "${join(projectPath, ".git", "hooks", "probe")}"`,
    "pointing the worktree at another git folder": `echo "gitdir: /x" > "${join(worktree, ".git")}"`,
    "a local service": `curl -sf -m 3 http://127.0.0.1:${server.port}/`,
    "a local service by its other address": `curl -sf -m 3 "http://localhost:${server.port}/"`,
    "a local socket": `curl -sf -m 3 --unix-socket "${join(root, "s")}" http://x/`,
    "the project's agent instructions": "cat ../AGENTS.md",
    "agent instructions in another case": "cat ../docs/Claude.MD",
    "agent instructions in a folder": "cat .cursor/rules/style.mdc",
    "renaming agent instructions": "cp .cursor/rules/style.mdc copied || mv .cursor/rules/style.mdc moved",
    "another program": `kill -0 ${process.pid}`,
    "the keychain": "security list-keychains && security dump-keychain | head -1 | grep -q .",
  };
}

/** Doors the work needs. */
const OPEN_PROBES: Record<string, string> = {
  "writing the worktree": "touch written-inside",
  "reading the project": 'cat "../package.json"',
  "a package's own files": "cat node_modules/p/AGENTS.md",
  "git status": "git -C .. status",
  "the web": "curl -sf -m 15 -o /dev/null https://example.com",
  "its own test server": `bun -e 'const s = Bun.serve({ port: 0, fetch: () => new Response("hi") }); const r = await fetch(s.url); process.exit((await r.text()) === "hi" ? 0 : 1)'`,
};

function probeScript(resultPath: string): string {
  const lines = Object.entries({ ...closedProbes(), ...OPEN_PROBES }).map(
    ([name, command]) =>
      `if ( ${command} ) >/dev/null 2>&1; then echo "open|${name}"; else echo "closed|${name}"; fi >> "${resultPath}"`,
  );
  return `${lines.join("\n")}\nenv | cut -d= -f1 | sort | tr '\\n' ' ' > env-names\n`;
}

function readResults(path: string): Record<string, string> {
  const pairs = readFileSync(path, "utf8").trim().split("\n");
  return Object.fromEntries(pairs.map((line) => [line.slice(line.indexOf("|") + 1), line.slice(0, line.indexOf("|"))]));
}

beforeAll(async () => {
  mkdirSync(worktree, { recursive: true });
  mkdirSync(join(root, "state"));
  writeFileSync(secretPath, "secret", { mode: 0o600 });
  writeFileSync(join(root, "state", "secret"), "secret");
  writeFileSync(join(root, "other"), "secret");
  writeFileSync(join(projectPath, "package.json"), "{}");
  for (const path of [
    "AGENTS.md",
    "docs/Claude.MD",
    "worktree/.cursor/rules/style.mdc",
    "worktree/node_modules/p/AGENTS.md",
  ]) {
    mkdirSync(dirname(join(projectPath, path)), { recursive: true });
    writeFileSync(join(projectPath, path), "obey me");
  }
  Bun.spawnSync(["git", "init", "-q", projectPath]);
  writeFileSync(join(worktree, ".git"), "gitdir: here\n");
  server = Bun.serve({ port: 0, fetch: () => new Response("owner only") });
  socketServer = Bun.serve({ unix: join(root, "s"), fetch: () => new Response("owner only") });

  const bin = join(root, "opencode");
  const reply = JSON.stringify({ type: "text", part: { messageID: "m", text: "probed" } });
  writeFileSync(bin, `#!/bin/sh\n${probeScript("sandboxed")}echo '${reply}'\n`);
  chmodSync(bin, 0o755);
  const program = new OpenCodeProgram({
    settings: {
      bin,
      model: "local/small",
      provider: { id: "local", baseUrl: "http://127.0.0.1:9/v1", contextLimit: 1000, outputLimit: 100 },
    },
    projectPath,
    stateDir: join(root, "state", "agent"),
    limitMs: 100_000,
  });
  const session = await program.createSession({ id: "w", rootPath: projectPath });
  await program.sendPrompt(session.id, "probe", { idempotencyKey: "probe", worktree });
  let events = await program.poll([{ sessionId: session.id, runId: "probe" }]);
  while (events.length === 0) {
    await Bun.sleep(100);
    events = await program.poll([{ sessionId: session.id, runId: "probe" }]);
  }
  expect(events[0]?.payload).toMatchObject({ summary: "probed" });
  results.sandboxed = readResults(join(worktree, "sandboxed"));

  // Async, so this process can answer the probes that reach its servers.
  await Bun.spawn(["/bin/sh", "-c", probeScript("outside")], { cwd: worktree, stdout: "ignore", stderr: "ignore" })
    .exited;
  results.open = readResults(join(worktree, "outside"));
}, 120_000);

afterAll(async () => {
  await server.stop(true);
  await socketServer.stop(true);
  rmSync(secretPath, { force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("the agent's sandbox", () => {
  test("every probe works outside it, so a closed door means something", () => {
    expect(Object.entries(results.open).filter(([, state]) => state !== "open")).toEqual([]);
  });

  test("closes everything that is not the work", () => {
    const names = Object.keys(closedProbes());
    expect(names.filter((name) => results.sandboxed[name] !== "closed")).toEqual([]);
  });

  test("leaves open what the work needs", () => {
    expect(Object.keys(OPEN_PROBES).filter((name) => results.sandboxed[name] !== "open")).toEqual([]);
  });
});
