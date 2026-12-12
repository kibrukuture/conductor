import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChangeSet } from "#src/app/chat/change-set.ts";
import { listChatMessages } from "#src/app/chat/chat-message.ts";
import { ChatTerminal } from "#src/app/chat/chat-terminal.ts";
import { undoOrder } from "#src/app/chat/undo-order.ts";
import { runCli } from "#src/app/cli.ts";
import { listUnfinishedIdeas, submitIdea } from "#src/capabilities/plans/index.ts";
import { listTaskFiles } from "#src/engine/domain/task-files.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { type Clock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { messageOf, projectDir, standInCompliantCheck } from "#test/helpers.ts";

const CONFIG = { ...DEFAULT_CONFIG, daemon: { ...DEFAULT_CONFIG.daemon, tickMs: 5 } };
const step = {
  key: "greet",
  title: "write it",
  description: "create added.txt",
  // A command may hold the same three backticks that end the reply.
  acceptance: [{ kind: "command", command: "test -f added.txt || echo '```'" }],
};
const PLAN_REPLY = `\`\`\`json\n${JSON.stringify({ title: "add a greeting", goal: "a file", steps: [step] }, null, 1)}\n\`\`\``;

class ChatRuntime extends FakeRuntime {
  readonly planFiles: (readonly string[])[] = [];
  readonly stepFiles: (readonly string[])[] = [];

  override sendPrompt(...args: Parameters<FakeRuntime["sendPrompt"]>) {
    const [sessionId, prompt, options] = args;
    const workDir = /Work in (\S+) on branch/.exec(prompt)?.[1];
    if (prompt.includes("__planning")) {
      this.planFiles.push(options.files ?? []);
      this.scriptSession(sessionId, [{ outcome: "ok", payload: { summary: PLAN_REPLY } }]);
    } else if (prompt.startsWith("You answer the owner")) {
      const summary = prompt.includes("make it blue") ? "BUILD" : "Three tests.";
      this.scriptSession(sessionId, [{ outcome: "ok", payload: { summary } }]);
    } else if (workDir) {
      this.stepFiles.push(options.files ?? []);
      writeFileSync(join(workDir, "added.txt"), "added\n");
    }
    return super.sendPrompt(...args);
  }
}

function engine() {
  const startedAt = Date.now();
  const clock: Clock = { now: () => startedAt + (Date.now() - startedAt) * 1000 };
  const root = realpathSync(projectDir());
  const db = openDatabase(":memory:");
  const runtime = new ChatRuntime();
  const options = { checkTarget: standInCompliantCheck, db, clock, runtime, ownerId: "daemon", config: CONFIG };
  const conductor = new Conductor({ ...options, workspaceRoot: root });
  conductor.registerWorkspace({ name: "w", rootPath: root });
  return { conductor, db, root, runtime };
}

/** Types into a chat and closes it again. Every piece is one chunk, as a terminal sends it. */
async function chatWith(conductor: Conductor, pieces: readonly (string | (() => boolean))[]): Promise<string> {
  const writes: string[] = [];
  const terminal = { columns: 100, rows: 40, write: (text: string) => writes.push(text) };
  const startWork = () => undefined;
  const chatTerminal = new ChatTerminal({ conductor, config: CONFIG, configPath: "unused", startWork }, terminal);
  async function* input() {
    for (const piece of pieces) {
      if (typeof piece === "string") yield Buffer.from(piece);
      else {
        for (let tries = 0; !piece() && tries < 400; tries += 1) await Bun.sleep(10);
        expect(piece()).toBe(true);
      }
    }
    yield Buffer.from("\u0004");
  }
  await chatTerminal.run(input());
  return writes.join("");
}

test("an order with a picture is built with that picture, shown, and taken back", async () => {
  const { conductor, db, root, runtime } = engine();
  const picture = join(mkdtempSync(join(tmpdir(), "conductor-picture-")), "my sketch.png");
  writeFileSync(picture, "picture");
  const isOrdered = () => listUnfinishedIdeas(conductor).length === 1;
  const drawn = await chatWith(conductor, [
    `\u001b[200~${picture.replaceAll(" ", "\\ ")}\u001b[201~`,
    "Add a greeting like this picture",
    "\r",
    isOrdered,
  ]);
  expect(Bun.stripANSI(drawn)).toContain("▣ my sketch.png");
  expect(drawn.endsWith("\u001b[?25h\u001b[?1049l")).toBe(true);

  const task = mustExist(listUnfinishedIdeas(conductor)[0], "order");
  const [kept] = listTaskFiles(db, task.id);
  const keptPath = mustExist(kept, "kept file").path;
  expect(task.body).toContain("my sketch.png");
  expect(listChatMessages(db).at(-1)).toMatchObject({ author: "owner", task_id: task.id });

  const context = { conductor, db, config: CONFIG, out: () => undefined };
  expect(await runCli(["run", "--quiet"], context)).toBe(0);
  expect(runtime.planFiles).toEqual([[keptPath]]);
  expect(runtime.stepFiles).toEqual([[keptPath]]);

  const changes = readChangeSet(conductor, task.id);
  expect(changes.isOpen).toBe(false);
  expect(changes.files.map((file) => [file.path, file.kind])).toEqual([["added.txt", "added"]]);

  // The owner's uncommitted work is never risked for an undo.
  writeFileSync(join(root, "added.txt"), "mine\n");
  expect(messageOf(catchError(() => undoOrder(conductor, task.id)))).toContain("uncommitted changes");
  expect(readFileSync(join(root, "added.txt"), "utf8")).toBe("mine\n");
  writeFileSync(join(root, "added.txt"), "added\n");

  expect(undoOrder(conductor, task.id)).toBe("add a greeting");
  expect(existsSync(join(root, "added.txt"))).toBe(false);
  expect(messageOf(catchError(() => undoOrder(conductor, task.id)))).toContain("already taken back");
  // Taking it back is the owner's choice: the work does not start again by itself.
  await conductor.tick();
  expect(listUnfinishedIdeas(conductor)).toHaveLength(0);
}, 60_000);

test("a question is answered, and a short order still becomes work", async () => {
  const { conductor, db } = engine();
  const isAnswered = () => listChatMessages(db).at(-1)?.body === "Three tests.";
  const isOrdered = () => listUnfinishedIdeas(conductor).length === 1;
  await chatWith(conductor, ["how many tests do we have?", "\r", isAnswered, "make it blue", "\r", isOrdered]);
  const bodies = listChatMessages(db).map((message) => [message.author, message.body, message.task_id !== null]);
  expect(bodies.filter(([author]) => author === "owner")).toEqual([
    ["owner", "how many tests do we have?", false],
    ["owner", "make it blue", true],
  ]);
}, 30_000);

test("/stop stops a run nobody watches, and /resume lets the next one work", async () => {
  const { conductor, db } = engine();
  const context = { conductor, db, config: CONFIG, out: () => undefined };
  await chatWith(conductor, ["Add a greeting to the page", "\r", () => listUnfinishedIdeas(conductor).length === 1]);
  await chatWith(conductor, ["/stop", "\r", () => conductor.isKilled()]);
  expect(await runCli(["run", "--quiet"], context)).toBe(130);
  await chatWith(conductor, ["/resume", "\r", () => !conductor.isKilled()]);
  expect(await runCli(["run", "--quiet"], context)).toBe(0);
}, 60_000);

test("an order from the command line is in the chat, and clearing keeps what is still being built", async () => {
  const { conductor, db } = engine();
  const task = submitIdea(conductor, "Add a greeting");
  await chatWith(conductor, ["how are you?", "\r", () => listChatMessages(db).at(-1)?.author === "conductor"]);
  expect(listChatMessages(db)[0]).toMatchObject({ body: "Add a greeting", task_id: task.id });
  await chatWith(conductor, ["/clear", "\r", () => listChatMessages(db).length === 1]);
  expect(listChatMessages(db)[0]?.task_id).toBe(task.id);
}, 30_000);

function catchError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}
