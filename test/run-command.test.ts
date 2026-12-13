import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "#src/app/cli.ts";
import { renderCodeRules } from "#src/capabilities/enforcement/index.ts";
import {
  getPlan,
  listPlans,
  readIdeaError,
  readRefusal,
  readTaskRequest,
  submitIdea,
} from "#src/capabilities/plans/index.ts";
import { ensureProjectRepository, resolveBase } from "#src/capabilities/truth/index.ts";
import { getTask } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { RuntimeUnavailableError } from "#src/runtime/runtime-failure.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { type Clock, FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { messageOf, rejectionOf } from "#test/checked-reads.ts";
import { projectDir, standInProject } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const CONFIG = { ...DEFAULT_CONFIG, daemon: { ...DEFAULT_CONFIG.daemon, tickMs: 5 } };

const PLAN_REPLY = `\`\`\`json\n${JSON.stringify({
  title: "add a greeting",
  goal: "a greeting file",
  steps: [
    {
      key: "greet",
      title: "write it",
      description: "create added.txt",
      acceptance: [{ kind: "command", command: "test -f added.txt" }],
    },
  ],
})}\n\`\`\``;

function git(root: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

/** An agent that answers a planning turn with `replies` in order, then with a good plan. */
class PlanningRuntime extends FakeRuntime {
  readonly planningPrompts: { sessionId: string; prompt: string }[] = [];
  isDown = false;
  private replies: string[];

  constructor(replies: string[] = []) {
    super({
      onPrompt: (sessionId, prompt) => {
        if (prompt.includes("__planning")) {
          this.planningPrompts.push({ sessionId, prompt });
          this.scriptSession(sessionId, [{ outcome: "ok", payload: { summary: this.replies.shift() ?? PLAN_REPLY } }]);
        }
        const workDir = /Work in (\S+) on branch/.exec(prompt)?.[1];
        if (workDir) writeFileSync(join(workDir, "added.txt"), "added\n");
      },
    });
    this.replies = replies;
  }

  override createSession(...args: Parameters<FakeRuntime["createSession"]>) {
    if (this.isDown) return Promise.reject(new RuntimeUnavailableError("the agent is not running", false));
    return super.createSession(...args);
  }
}

function engine(runtime: FakeRuntime, clock: Clock = new FixedClock(NOW), root = realpathSync(projectDir())) {
  const db = openDatabase(":memory:");
  const conductor = new Conductor({
    ...standInProject,
    db,
    clock,
    runtime,
    ownerId: "daemon",
    workspaceRoot: root,
    config: CONFIG,
  });
  conductor.registerWorkspace({ name: "w", rootPath: root });
  return { conductor, db, root };
}

describe("planning an idea", () => {
  function fixture(replies: string[] = []) {
    const runtime = new PlanningRuntime(replies);
    const clock = new FixedClock(NOW);
    const { conductor, db } = engine(runtime, clock);
    const idea = submitIdea(conductor, "Add a greeting");
    const tick = async (count: number, stepMs = MINUTE) => {
      for (let index = 0; index < count; index += 1) {
        await conductor.planIdeaTasks();
        for (const event of await conductor.pollRuntime()) conductor.ingestRuntimeEvent(event, clock.now());
        await conductor.processOutbox(100);
        clock.advance(stepMs);
      }
    };
    const planId = () => getTask(db, idea.id)?.plan_id ?? null;
    return { runtime, clock, conductor, db, idea, tick, planId };
  }

  test("a plan that cannot be read goes back to the agent with the reason", async () => {
    const { runtime, tick, planId } = fixture(["Sure! I will do it."]);
    await tick(12);
    expect(planId()).not.toBeNull();
    expect(runtime.planningPrompts).toHaveLength(2);
    expect(runtime.planningPrompts[0]?.prompt).not.toContain("was not accepted");
    expect(runtime.planningPrompts[1]?.prompt).toContain("no fenced json block found");
    // The agent keeps what it learned: it is the same session.
    expect(runtime.planningPrompts[1]?.sessionId).toBe(mustExist(runtime.planningPrompts[0], "first").sessionId);
  });

  test("the planner knows the code rules, and a plan that asks for a forbidden file goes back with the reason", async () => {
    const impossible = PLAN_REPLY.replace(
      "test -f added.txt",
      "test -s types/added.d.ts && grep -q declare types/added.d.ts",
    );
    const { runtime, tick, planId } = fixture([impossible]);
    await tick(12);
    expect(planId()).not.toBeNull();
    expect(runtime.planningPrompts).toHaveLength(2);
    expect(runtime.planningPrompts[0]?.prompt).toContain(renderCodeRules());
    expect(runtime.planningPrompts[1]?.prompt).toContain("names types/added.d.ts");
  });

  test("a session that keeps giving bad plans is replaced by a fresh one, without end", async () => {
    const { runtime, tick, planId } = fixture(Array.from({ length: 7 }, () => "no plan"));
    await tick(120);
    expect(planId()).not.toBeNull();
    const sessions = runtime.planningPrompts.map((sent) => sent.sessionId);
    expect(sessions).toHaveLength(8);
    expect(new Set(sessions).size).toBe(3);
  });

  const NO_WORK = '```json\n{"noWork": "One test wants 4 and the other wants 5."}\n```';

  test("an order ends when two planners, each in its own session, find nothing honest to do", async () => {
    const { runtime, conductor, db, idea, tick, planId } = fixture([NO_WORK, NO_WORK]);
    await tick(8, 1);
    const [first, second, ...others] = runtime.planningPrompts;
    expect(others).toEqual([]);
    expect(second?.sessionId).not.toBe(mustExist(first, "first").sessionId);
    expect(second?.prompt).toContain("Another planner sees nothing to do");
    expect(second?.prompt).toContain("One test wants 4");
    expect(planId()).toBeNull();
    expect(getTask(db, idea.id)?.status).toBe("dropped");
    expect(readRefusal(conductor, idea.id)).toBe("One test wants 4 and the other wants 5.");
  });

  test("one planner that sees nothing to do is not believed, also when it only leaves the steps out", async () => {
    const empty = '```json\n{"title": "t", "goal": "it cannot be done", "steps": []}\n```';
    for (const replies of [[NO_WORK], [empty], [NO_WORK, "Sure!", empty]]) {
      const { runtime, conductor, idea, tick, planId } = fixture([...replies]);
      await tick(60);
      expect(planId()).not.toBeNull();
      expect(runtime.planningPrompts).toHaveLength(replies.length + 1);
      expect(readRefusal(conductor, idea.id)).toBeNull();
    }
  });

  test("an agent that is down is waited for, and asked less and less often", async () => {
    const { runtime, clock, conductor, idea, tick, planId } = fixture();
    runtime.isDown = true;
    let createCount = 0;
    const original = runtime.createSession.bind(runtime);
    runtime.createSession = (...args) => {
      createCount += 1;
      return original(...args);
    };
    clock.advance(1);
    await tick(600, 10_000);
    expect(planId()).toBeNull();
    expect(createCount).toBeGreaterThan(5);
    expect(createCount).toBeLessThan(60);
    expect(readIdeaError(conductor, idea.id)).toContain("the agent is not running");

    runtime.isDown = false;
    await tick(10);
    expect(planId()).not.toBeNull();
    expect(listPlans(conductor.db)).toHaveLength(1);
  });

  test("a turn that fails, and a reply that never comes, are asked again", async () => {
    const { runtime, conductor, db, idea, clock, tick, planId } = fixture();
    await conductor.planIdeaTasks();
    const first = mustExist(readTaskRequest(conductor, idea.id), "request");
    await conductor.pollRuntime(); // the reply is lost
    conductor.ingestRuntimeEvent(
      {
        source: "opencode",
        sourceEventId: "lost-1",
        type: "run_failed",
        payload: {
          sessionId: mustExist(runtime.planningPrompts[0], "sent").sessionId,
          idempotencyKey: `tracked:${first.id}`,
          error: "thread failed",
        },
        receivedAt: clock.now(),
      },
      clock.now(),
    );
    await conductor.processOutbox(100);
    expect(readTaskRequest(conductor, idea.id)?.error).toBe("thread failed");

    clock.advance(10 * MINUTE);
    await conductor.planIdeaTasks();
    await conductor.pollRuntime(); // lost again, and nothing reports it
    await tick(50);
    expect(planId()).toBeNull();
    expect(runtime.planningPrompts).toHaveLength(2);
    await tick(30);
    expect(planId()).not.toBeNull();
    expect(getTask(db, idea.id)?.status).toBe("planned");
  });

  test("the same unfinished idea is continued, not started twice", () => {
    const { conductor, idea } = fixture();
    expect(submitIdea(conductor, " Add a greeting ").id).toBe(idea.id);
    expect(submitIdea(conductor, "Something else").id).not.toBe(idea.id);
  });
});

describe("preparing the project", () => {
  test("a folder becomes a repository; its files are kept and secrets stay out", async () => {
    const root = projectDir();
    writeFileSync(join(root, "main.ts"), "export {};\n");
    writeFileSync(join(root, ".env"), "TOKEN=1\n");
    writeFileSync(join(root, "key [1].pem"), "-----BEGIN RSA PRIVATE KEY-----\nabc\n");
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "node_modules", "x.js"), "1\n");

    const result = await ensureProjectRepository(root);
    expect(result).toEqual({
      isCreated: true,
      savedPaths: [],
      isApart: false,
      unsavedReason: null,
      secretPaths: ["key [1].pem"],
    });
    expect(git(root, "ls-files")).toBe("main.ts");
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(existsSync(join(root, "key [1].pem"))).toBe(true);
    expect(existsSync(join(root, ".gitignore"))).toBe(false);

    const head = git(root, "rev-parse", "HEAD");
    expect(await ensureProjectRepository(root)).toEqual({
      isCreated: false,
      savedPaths: [],
      isApart: false,
      unsavedReason: null,
      secretPaths: [],
    });
    expect(git(root, "rev-parse", "HEAD")).toBe(head);
  });

  /** A project with one commit, and a clone of it that counts as the owner's folder. */
  function clonedProject() {
    const origin = projectDir();
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "main.ts"), "export {};\n");
    git(origin, "add", "main.ts");
    git(origin, "-c", "user.name=o", "-c", "user.email=o@example.test", "commit", "-q", "-m", "base");
    const root = projectDir();
    git(root, "clone", "-q", origin, ".");
    return { origin, root };
  }

  function commitIn(root: string, path: string, body: string): void {
    writeFileSync(join(root, path), body);
    git(root, "add", path);
    git(root, "-c", "user.name=o", "-c", "user.email=o@example.test", "commit", "-q", "-m", path);
  }

  test("uncommitted changes are committed first, and secrets stay out", async () => {
    const { root } = clonedProject();
    writeFileSync(join(root, "main.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "draft.ts"), "export const b = 2;\n");
    writeFileSync(join(root, ".env"), "TOKEN=1\n");
    writeFileSync(join(root, "key.pem"), "-----BEGIN RSA PRIVATE KEY-----\nabc\n");

    const result = await ensureProjectRepository(root);

    expect(result.savedPaths.toSorted()).toEqual(["draft.ts", "main.ts"]);
    expect(result.secretPaths).toEqual(["key.pem"]);
    expect(git(root, "ls-files")).toBe("draft.ts\nmain.ts");
    expect(git(root, "status", "--porcelain")).toBe("");
    // A plan starts from the owner's version, not from the older one on the remote.
    expect(resolveBase(root, "main")).toBe(git(root, "rev-parse", "HEAD"));
  });

  test("a secret added to a committed file is never committed", async () => {
    const { root } = clonedProject();
    writeFileSync(join(root, "main.ts"), "-----BEGIN RSA PRIVATE KEY-----\nabc\n");
    writeFileSync(join(root, "draft.ts"), "export const b = 2;\n");
    expect(await ensureProjectRepository(root)).toMatchObject({ savedPaths: ["draft.ts"], secretPaths: ["main.ts"] });
    expect(git(root, "show", "HEAD:main.ts")).toBe("export {};");
    expect(git(root, "diff", "--name-only")).toBe("main.ts");
  });

  test("saved changes are joined with newer work on the remote", async () => {
    const { origin, root } = clonedProject();
    commitIn(origin, "remote.ts", "export const r = 1;\n");
    writeFileSync(join(root, "draft.ts"), "export const b = 2;\n");
    expect(await ensureProjectRepository(root)).toMatchObject({ savedPaths: ["draft.ts"], isApart: false });
    expect(git(root, "ls-files")).toBe("draft.ts\nmain.ts\nremote.ts");
    expect(resolveBase(root, "main")).toBe(git(root, "rev-parse", "HEAD"));
  });

  test("a conflict with the remote is undone, and work starts from the remote", async () => {
    const { origin, root } = clonedProject();
    commitIn(origin, "main.ts", "export const r = 1;\n");
    writeFileSync(join(root, "main.ts"), "export const mine = 2;\n");
    expect((await ensureProjectRepository(root)).isApart).toBe(true);
    expect(git(root, "show", "HEAD:main.ts")).toBe("export const mine = 2;");
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(resolveBase(root, "main")).toBe(git(origin, "rev-parse", "HEAD"));
  });

  test("changes on the owner's own branch are left alone", async () => {
    const { root } = clonedProject();
    git(root, "checkout", "-q", "-b", "mine");
    writeFileSync(join(root, "main.ts"), "export const a = 1;\n");
    const result = await ensureProjectRepository(root);
    expect(result.savedPaths).toEqual([]);
    expect(result.unsavedReason).toContain("they are on mine");
    expect(git(root, "diff", "--name-only")).toBe("main.ts");
  });

  test("a folder inside another repository is refused", async () => {
    const root = projectDir();
    git(root, "init", "-q");
    mkdirSync(join(root, "inner"));
    expect(messageOf(await rejectionOf(ensureProjectRepository(join(root, "inner"))))).toContain(
      "is inside the repository",
    );
  });
});

test("conductor run takes an idea from an empty folder to merged work", async () => {
  // Real time, but waits between tries pass a thousand times faster.
  const startedAt = Date.now();
  const clock: Clock = { now: () => startedAt + (Date.now() - startedAt) * 1000 };
  const runtime = new PlanningRuntime(["not a plan"]);
  const { conductor, db, root } = engine(runtime, clock);
  const lines: string[] = [];
  const context = { conductor, db, config: CONFIG, out: (text: string) => lines.push(text) };

  const code = await runCli(["run", "Add a greeting"], context);

  expect(code).toBe(0);
  expect(readFileSync(join(root, "added.txt"), "utf8")).toBe("added\n");
  expect(git(root, "status", "--porcelain")).toBe("");
  expect(git(root, "branch", "--list", "conductor/*")).toBe("");
  expect(listPlans(db).map((plan) => getPlan(db, plan.id)?.status)).toEqual(["done"]);
  expect(lines.join("\n")).toContain("trying again by itself after: no fenced json block found");
  expect(lines.at(-1)).toBe("add a greeting: done and merged");

  // Nothing is left to continue, and it says so instead of waiting.
  expect(messageOf(await rejectionOf(runCli(["run"], context)))).toContain("nothing is unfinished here");
}, 60_000);

test("in a terminal, conductor run draws the live screen and leaves a summary", async () => {
  const startedAt = Date.now();
  const clock: Clock = { now: () => startedAt + (Date.now() - startedAt) * 1000 };
  const { conductor, db, root } = engine(new PlanningRuntime(), clock);
  const writes: string[] = [];
  const terminal = { columns: 100, rows: 40, write: (text: string) => writes.push(text) };
  const lines: string[] = [];
  const context = { conductor, db, config: CONFIG, terminal, out: (text: string) => lines.push(text) };
  writeFileSync(join(root, "README.md"), "# mine\n");

  expect(await runCli(["run", "Add a greeting"], context)).toBe(0);

  const summary = Bun.stripANSI(writes.join("").split("\u001b[?1049l").at(-1) ?? "");
  expect(writes[0]).toContain("\u001b[?1049h");
  expect(summary).toContain("Merged into m");
  expect(summary).toContain("added.txt");
  expect(lines.join("\n")).not.toContain("planning");

  // Looking again later shows the same result, and starts nothing.
  writes.length = 0;
  expect(await runCli(["status"], context)).toBe(0);
  expect(Bun.stripANSI(writes.join(""))).toContain("This was the last one.");
  expect(writes.join("")).not.toContain("\u001b[?1049h");
}, 60_000);
