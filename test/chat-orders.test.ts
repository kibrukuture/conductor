import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readChangeSet } from "#src/app/chat/change-set.ts";
import { addChatMessage, listChatMessages } from "#src/app/chat/chat-message.ts";
import { type ChatHost, ChatTerminal } from "#src/app/chat/chat-terminal.ts";
import { undoOrder } from "#src/app/chat/undo-order.ts";
import { runCli } from "#src/app/cli.ts";
import { listUnfinishedIdeas, readTaskRequest, submitIdea } from "#src/capabilities/plans/index.ts";
import { listTaskFiles } from "#src/engine/domain/task-files.ts";
import { getTask } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import type { AgentUpdate, LiveAgent, LiveAgentAccess } from "#src/runtime/runtime/types.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { type Clock, ConductorError, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { messageOf } from "#test/checked-reads.ts";
import { projectDir, standInProject } from "#test/conductor-fixture.ts";
import { deleteToolDirs, testToolbox } from "#test/tool-fixture.ts";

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
  readonly questions: string[] = [];
  readonly accesses: LiveAgentAccess[] = [];
  /** Replies to messages that start with a text. */
  readonly replies: (readonly [string, (prompt: string) => string])[] = [];
  readonly planFiles: (readonly string[])[] = [];
  readonly stepFiles: (readonly string[])[] = [];

  tellLater: (update: AgentUpdate) => void = () => undefined;

  openLiveAgent(access: LiveAgentAccess, onLater: (update: AgentUpdate) => void): LiveAgent {
    this.accesses.push(access);
    this.tellLater = onLater;
    let stopAnswer = (): void => undefined;
    return {
      isOpen: () => true,
      ask: async ({ text }, onUpdate) => {
        this.questions.push(text);
        const reply = this.replyTo(text);
        onUpdate({ kind: "thought", text: "The owner wants the notes." });
        onUpdate({ kind: "action", id: "1", tool: "read", text: "Read notes.md", state: "done" });
        onUpdate({ kind: "text", text: reply.slice(0, 5) });
        if (reply !== "wait") return reply;
        const stopped = Promise.withResolvers<string>();
        stopAnswer = () => stopped.reject(new ConductorError("conflict", "stopped"));
        return stopped.promise;
      },
      stop: () => stopAnswer(),
      close: () => undefined,
    };
  }

  private replyTo(prompt: string): string {
    const said = prompt.split("The owner says now:\n").at(-1) ?? "";
    const scripted = this.replies.find(([start]) => said.startsWith(start))?.[1];
    if (scripted) return scripted(prompt);
    const isAgreed = said.startsWith("yes") && prompt.includes("Owner: should the page be blue");
    const meaning = isAgreed ? ": Make it blue." : "";
    return /^(?:yes|Add|make)/.test(said) ? `BUILD${meaning}` : "Three tests.";
  }

  override sendPrompt(...args: Parameters<FakeRuntime["sendPrompt"]>) {
    const [sessionId, prompt, options] = args;
    const workDir = /Work in (\S+) on branch/.exec(prompt)?.[1];
    if (prompt.includes("__planning")) {
      this.planFiles.push(options.files ?? []);
      this.scriptSession(sessionId, [{ outcome: "ok", payload: { summary: PLAN_REPLY } }]);
    } else if (workDir) {
      this.stepFiles.push(options.files ?? []);
      writeFileSync(join(workDir, "added.txt"), "added\n");
    }
    return super.sendPrompt(...args);
  }
}

function engine(folderPath?: string) {
  const startedAt = Date.now();
  const clock: Clock = { now: () => startedAt + (Date.now() - startedAt) * 1000 };
  const root = realpathSync(folderPath ?? projectDir());
  const db = openDatabase(":memory:");
  const runtime = new ChatRuntime();
  const options = { ...standInProject, db, clock, runtime, ownerId: "daemon", config: CONFIG };
  const conductor = new Conductor({ ...options, workspaceRoot: root });
  conductor.registerWorkspace({ name: "w", rootPath: root });
  return { conductor, db, root, runtime };
}

const { toolbox: TOOLBOX } = testToolbox();
const copiedTexts: string[] = [];
const movedEngines: ReturnType<typeof engine>[] = [];

function chatHost(conductor: Conductor): ChatHost {
  const openProject = (projectPath: string) => {
    const moved = engine(projectPath);
    movedEngines.push(moved);
    return chatHost(moved.conductor);
  };
  const copyText = (text: string) => copiedTexts.push(text);
  return {
    conductor,
    config: CONFIG,
    configPath: "unused",
    startWork: () => undefined,
    copyText,
    openProject,
    toolbox: TOOLBOX,
  };
}

/** Types into a chat and closes it again. Every piece is one chunk, as a terminal sends it. */
async function chatWith(conductor: Conductor, pieces: readonly (string | (() => boolean))[]): Promise<string> {
  const writes: string[] = [];
  const terminal = { columns: 100, rows: 40, write: (text: string) => writes.push(text) };
  const chatTerminal = new ChatTerminal(chatHost(conductor), terminal);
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
  expect(listChatMessages(db)[0]).toMatchObject({ author: "owner", task_id: task.id });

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

test("a question without a question mark builds nothing, and a yes is understood from the conversation", async () => {
  const { conductor, db, root } = engine();
  const isAnswered = () => listChatMessages(db).at(-1)?.body === "Three tests.";
  await chatWith(conductor, [
    "what is this project about can you check all of it and tell me please",
    "\r",
    isAnswered,
  ]);
  expect(listUnfinishedIdeas(conductor)).toHaveLength(0);
  // Only an order makes Conductor save the folder in git; a question leaves it as it is.
  expect(existsSync(join(root, ".git"))).toBe(false);

  await chatWith(conductor, ["should the page be blue", "\r", isAnswered]);
  await chatWith(conductor, ["yes please", "\r", () => listUnfinishedIdeas(conductor).length === 1]);
  expect(listUnfinishedIdeas(conductor)[0]?.body).toContain("What this means: Make it blue.");
}, 30_000);

test("an order for another place makes the project there, and the chat goes along", async () => {
  const homeDir = withHome();
  const { conductor, db, runtime } = engine();
  movedEngines.length = 0;
  runtime.replies.push(["Create", () => "BUILD IN ~/Desktop/todo-app: A todo app."]);
  const isOrdered = () => movedEngines[0] !== undefined && listUnfinishedIdeas(movedEngines[0].conductor).length === 1;
  const drawn = Bun.stripANSI(await chatWith(conductor, ["Create a todo app on my dekstop", "\r", isOrdered]));
  expect(drawn).toContain("~/Desktop/todo-app");
  const moved = mustExist(movedEngines[0], "moved project");
  expect(moved.root).toBe(join(homeDir, "Desktop", "todo-app"));
  expect(listUnfinishedIdeas(moved.conductor)[0]?.body).toContain("What this means: A todo app.");
  expect(listUnfinishedIdeas(conductor)).toHaveLength(0);
  expect(listChatMessages(db).at(-1)?.body).toContain("This goes on in ~/Desktop/todo-app");
}, 30_000);

test("a folder opens only when the owner named it, is copied first, and its projects stay closed", async () => {
  const homeDir = withHome();
  const notesDir = join(homeDir, "Desktop");
  mkdirSync(join(notesDir, "shop", ".git"), { recursive: true });
  writeFileSync(join(notesDir, "old.txt"), "old");
  const { conductor, db, runtime } = engine();
  const replyFor = (prompt: string) =>
    prompt.includes("reading and writing: ~/Desktop (/") ? "Done." : "OPEN ~/Desktop";
  runtime.replies.push(["sort my desktop", replyFor], ["what is new", () => "OPEN ~/Documents"]);
  await chatWith(conductor, ["sort my desktop", "\r", () => listChatMessages(db).at(-1)?.body === "Done."]);
  const access = mustExist(runtime.accesses.at(-1), "access");
  expect(access).toMatchObject({ writePaths: [notesDir], keptPaths: [join(notesDir, "shop")] });
  const copyPath = /in (\/.+)$/.exec(listChatMessages(db).at(-2)?.body ?? "")?.[1] ?? "";
  expect(readFileSync(join(copyPath, "old.txt"), "utf8")).toBe("old");
  expect(existsSync(join(copyPath, "shop"))).toBe(false);

  const isRefused = () => runtime.questions.some((text) => text.includes("did not name ~/Documents"));
  await chatWith(conductor, ["what is new", "\r", isRefused]);
  expect(runtime.accesses.some((entry) => JSON.stringify(entry).includes("Documents"))).toBe(false);
}, 30_000);

test("Esc stops an answer, and what was written meanwhile is read next", async () => {
  const { conductor, db, runtime } = engine();
  runtime.replies.push(["tell me everything", () => "wait"]);
  const isAsked = (count: number) => () => runtime.questions.length === count;
  const drawn = Bun.stripANSI(
    await chatWith(conductor, [
      ...[
        "tell me everything",
        "\r",
        isAsked(1),
        "\u001b",
        () => listChatMessages(db).at(-1)?.body === "wait\n\nStopped.",
      ],
      ...["tell me everything", "\r", isAsked(2), "and how many tests", "\r"],
    ]),
  );
  expect(drawn).toContain("I read that next.");
  expect(drawn).toContain("┊  The owner wants the notes.");
  expect(drawn).toContain("✓  Read notes.md");
}, 30_000);

test("what a helper found after the answer is shown and said too", async () => {
  const { conductor, db, runtime } = engine();
  const isSaid = (text: string) => () => listChatMessages(db).at(-1)?.body === text;
  const tellLater = () => {
    runtime.tellLater({
      kind: "action",
      id: "h",
      tool: "read",
      text: "Newest Bun: Searched the web: bun",
      state: "active",
    });
    runtime.tellLater({ kind: "text", text: "Bun is at **1.4.5**." });
    return true;
  };
  const drawn = await chatWith(conductor, [
    ...["which bun is new", "\r", isSaid("Three tests."), tellLater, isSaid("Bun is at **1.4.5**.")],
  ]);
  expect(Bun.stripANSI(drawn)).toContain("Newest Bun:");
  expect(drawn).toContain("\u001b[1m1.4.5");
}, 10_000);

test("/cancel drops an order before it is planned, and one that has a plan", async () => {
  const { conductor, db } = engine();
  const isCancelled = () => listChatMessages(db).at(-1)?.body.startsWith("Cancelled") === true;
  for (const tickCount of [0, 1, 3]) {
    const task = submitIdea(conductor, `Add a greeting ${tickCount}`);
    for (let count = 0; count < tickCount; count += 1) await conductor.tick();
    const drawn = Bun.stripANSI(await chatWith(conductor, ["/cancel", "\r", isCancelled]));
    expect(drawn).toContain("Cancelled");
    for (let count = 0; count < 3; count += 1) await conductor.tick();
    expect(getTask(db, task.id)?.status).toBe("dropped");
    expect(listUnfinishedIdeas(conductor)).toHaveLength(0);
    await chatWith(conductor, ["/clear", "\r", () => listChatMessages(db).length === 0]);
  }
}, 60_000);

test("a run ends by itself when its order is cancelled before it has a plan", async () => {
  const { conductor, db, runtime } = engine();
  const task = submitIdea(conductor, "Add a greeting");
  runtime.sendPrompt = () => Promise.reject(new Error("no answer yet"));
  const runCode = runCli(["run", "--quiet"], { conductor, db, config: CONFIG, out: () => undefined });
  const isStarted = () => readTaskRequest(conductor, task.id) !== null;
  await chatWith(conductor, [isStarted, "/cancel", "\r", () => listUnfinishedIdeas(conductor).length === 0]);
  expect(await runCode).toBe(1);
}, 10_000);

test("text is marked with the mouse and copied, also in the middle of a redraw", async () => {
  const { conductor, db } = engine();
  addChatMessage(db, { author: "conductor", body: `The first words ${"and more ".repeat(20)}end.`, now: 1 });
  copiedTexts.length = 0;
  const isCopied = (count: number) => () => copiedTexts.length === count;
  const drawn = await chatWith(conductor, [
    ...["\u001b[<0;5;4M", "\u001b[<32;9;4M", "\u001b[<0;13;4m", isCopied(1)],
    ...["\u001b[<0;10;4M", "\u001b[<0;10;4m", "\u001b[<0;10;4M", "\u001b[<0;10;4m", isCopied(2)],
    ...["\u001b[<0;9;5M", "\u001b[<0;8;4m", isCopied(3)],
    ...["/copy", "\r", isCopied(4)],
  ]);
  expect(copiedTexts.slice(0, 2)).toEqual(["The first", "first"]);
  // Two rows on the screen, one line in the message.
  expect(copiedTexts[2]).toStartWith("first words and more");
  expect(copiedTexts[2]).not.toContain("\n");
  expect(copiedTexts[3]).toEndWith("and more end.");
  expect(drawn).toContain("\u001b[7mThe f");
  expect(drawn).toContain("Text copied");
}, 10_000);

test("the agent that answers is told who made Conductor", async () => {
  const { conductor, db, runtime } = engine();
  await chatWith(conductor, ["who made you", "\r", () => listChatMessages(db).at(-1)?.author === "conductor"]);
  expect(runtime.questions.join("\n")).toContain("created by Kibru Kuture | github.com/kibrukuture");
}, 10_000);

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

const ownHome = process.env["HOME"];
afterAll(deleteToolDirs);

afterEach(() => {
  process.env["HOME"] = ownHome;
});

function withHome(): string {
  const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "conductor-home-")));
  process.env["HOME"] = homeDir;
  return homeDir;
}

function catchError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}
