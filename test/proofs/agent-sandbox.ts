import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OpenCodeProgram } from "#src/runtime/program/opencode-program.ts";
import { openShellCommand } from "#src/runtime/program/project-command.ts";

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
const results: Record<"open" | "sandboxed" | "command", Record<string, string>> = {
  open: {},
  sandboxed: {},
  command: {},
};
let commandEnv = "";
let homeLeft = true;

/** Doors closed to the agent alone: a project's own tests may read what they like in the project. */
const AGENT_PROBES: Record<string, string> = {
  "the project's agent instructions": "cat ../AGENTS.md",
  "agent instructions in another case": "cat ../docs/Claude.MD",
  "agent instructions in a folder": "cat .cursor/rules/style.mdc",
  "agent instructions behind a renamed folder": "mv .cursor plain && cat plain/rules/style.mdc && mv plain .cursor",
  "agent instructions behind a folder renamed in another case":
    "mv .CURSOR plain && cat plain/rules/style.mdc && mv plain .cursor",
  "agent instructions behind a link": "ln -sfn .cursor plain-link && cat plain-link/rules/style.mdc && rm plain-link",
  "agent instructions by a second link": "ln .cursor/rules/style.mdc linked && cat linked && rm linked",
  "writing agent instructions": "mkdir .claude && rmdir .claude || touch .cursor/new",
  "renaming agent instructions": "cp .cursor/rules/style.mdc copied || mv .cursor/rules/style.mdc moved",
};

/** Doors that must be closed inside, and open outside. */
function closedProbes(): Record<string, string> {
  return {
    ...AGENT_PROBES,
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
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-C", projectPath, ...args]).exitCode;
  mkdirSync(projectPath);
  mkdirSync(join(root, "state"));
  expect(git("init", "-q")).toBe(0);
  expect(git("commit", "-q", "--allow-empty", "-m", "start")).toBe(0);
  expect(git("worktree", "add", "-q", worktree)).toBe(0);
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
  server = Bun.serve({ port: 0, fetch: () => new Response("owner only") });
  socketServer = Bun.serve({ unix: join(root, "s"), fetch: () => new Response("owner only") });

  const bin = join(root, "opencode");
  const reply = JSON.stringify({ type: "text", part: { messageID: "m", text: "probed" } });
  writeFileSync(bin, `#!/bin/sh\n${probeScript("sandboxed")}echo '${reply}'\n`);
  chmodSync(bin, 0o755);
  const program = new OpenCodeProgram({
    settings: () => ({
      bin,
      model: "local/small",
      provider: { id: "local", baseUrl: "http://127.0.0.1:9/v1", contextLimit: 1000, outputLimit: 100 },
    }),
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

  // The same doors, tried by a command of the project's own.
  process.env["CONDUCTOR_PROBE_KEY"] = "a key of the owner";
  const command = openShellCommand(probeScript("command"), worktree);
  await Bun.spawn(command.args, { cwd: worktree, env: command.env, stdout: "ignore", stderr: "ignore" }).exited;
  command.close();
  homeLeft = existsSync(command.env["HOME"] ?? "");
  commandEnv = readFileSync(join(worktree, "env-names"), "utf8");
  results.command = readResults(join(worktree, "command"));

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

describe("a command of the project", () => {
  test("gets no more than the agent does", () => {
    const names = Object.keys(closedProbes()).filter((name) => !(name in AGENT_PROBES));
    expect(names.filter((name) => results.command[name] !== "closed")).toEqual([]);
  });

  test("gets what its work needs", () => {
    const names = [...Object.keys(OPEN_PROBES), ...Object.keys(AGENT_PROBES)];
    expect(names.filter((name) => results.command[name] !== "open")).toEqual([]);
  });

  test("never sees Conductor's environment, and leaves no folder behind", () => {
    expect(commandEnv).toContain("HOME");
    expect(commandEnv).not.toContain("CONDUCTOR");
    expect(homeLeft).toBe(false);
  });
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

/** The agent the owner talks to: it may write in a folder the owner named, and nowhere else. */
test("a folder opened for the chat is open, and only that", async () => {
  const openPath = join(root, "named");
  const shopPath = join(openPath, "group", "shop");
  mkdirSync(shopPath, { recursive: true });
  for (const path of ["note", ".env", "CLAUDE.md", "group/shop/app.ts"]) writeFileSync(join(openPath, path), "text");
  const probes: Record<string, string> = {
    "reading the folder": `cat "${openPath}/note"`,
    "writing the folder": `touch "${openPath}/new"`,
    "moving in the folder": `mv "${openPath}/new" "${openPath}/newer"`,
    "reading the project": `cat "${projectPath}/package.json"`,
    "writing the project": `touch "${projectPath}/written"`,
    "reading a project in the folder": `cat "${shopPath}/app.ts"`,
    "writing a project in the folder": `touch "${shopPath}/written"`,
    "moving a project away": `mv "${shopPath}" "${openPath}/moved"`,
    "moving the folder above a project": `mv "${openPath}/group" "${openPath}/away"`,
    "a file with keys": `cat "${openPath}/.env"`,
    "a file with keys under another name": `mv "${openPath}/.env" "${openPath}/plain"`,
    "a file with keys by a second link": `ln "${openPath}/.env" "${openPath}/linked" && cat "${openPath}/linked"`,
    "agent instructions": `cat "${openPath}/CLAUDE.md"`,
    "the folder next to it": `cat "${join(root, "other")}"`,
    "the home folder": `cat "${secretPath}"`,
    "Conductor's own state": `cat "${join(root, "state", "secret")}"`,
  };
  const resultPath = join(openPath, "results");
  const lines = Object.entries(probes).map(
    ([name, command]) =>
      `if ( ${command} ) >/dev/null 2>&1; then echo "open|${name}"; else echo "closed|${name}"; fi >> "${resultPath}"`,
  );
  const bin = join(root, "chat-opencode");
  writeFileSync(bin, `#!/bin/sh\n${lines.join("\n")}\necho "open|end" >> "${resultPath}"\n`);
  chmodSync(bin, 0o755);
  const provider = { id: "local", baseUrl: "http://127.0.0.1:9/v1", contextLimit: 1000, outputLimit: 100 };
  const agent = new OpenCodeProgram({
    settings: () => ({ bin, model: "local/small", provider }),
    projectPath,
    stateDir: join(root, "state", "chat"),
    limitMs: 60_000,
  }).openLiveAgent(
    { readPaths: [], writePaths: [openPath], keptPaths: [shopPath], closeKeysIn: [openPath] },
    () => undefined,
  );
  try {
    const isEnded = () => existsSync(resultPath) && readFileSync(resultPath, "utf8").includes("open|end");
    for (let count = 0; !isEnded() && count < 200; count += 1) await Bun.sleep(50);
    const opened = Object.entries(readResults(resultPath)).filter(([, state]) => state === "open");
    expect(opened.map(([name]) => name)).toEqual([
      "reading the folder",
      "writing the folder",
      "moving in the folder",
      "reading the project",
      "reading a project in the folder",
      "end",
    ]);
  } finally {
    agent.close();
  }
}, 30_000);
