import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_ANSWER_STATE } from "#src/app/answer/answer-state.ts";
import { droppedPaths, isImageFile, keepOwnerFile, keepPastedText } from "#src/app/chat/attached-file.ts";
import { codeRows, drawChanges } from "#src/app/chat/change-frame.ts";
import { parseDiff } from "#src/app/chat/change-set.ts";
import { type ChatSnapshot, drawChat } from "#src/app/chat/chat-frame.ts";
import { applyKey, type ComposerState, composerRows, EMPTY_COMPOSER_STATE } from "#src/app/chat/composer.ts";
import { KeyDecoder, type KeyName } from "#src/app/chat/key-event.ts";
import { commandEntries, fileEntries, fileQuery } from "#src/app/chat/menu-entry.ts";
import { readReply, visibleText } from "#src/app/chat/owner-conversation.ts";
import type { IdeaSnapshot } from "#src/app/live/run-snapshot.ts";

const decode = (...chunks: string[]) => {
  const decoder = new KeyDecoder();
  return chunks.flatMap((chunk) => decoder.push(Buffer.from(chunk)));
};
const key = (name: KeyName) => ({ kind: "key" as const, name });
const typed = (text: string, ...names: KeyName[]): ComposerState =>
  names.reduce((state, name) => applyKey(state, key(name)), applyKey(EMPTY_COMPOSER_STATE, { kind: "text", text }));

describe("keys", () => {
  test("letters, control keys and arrows", () => {
    expect(decode("hé名\r\u001b[A\u0003")).toEqual([
      { kind: "text", text: "hé名" },
      key("enter"),
      key("up"),
      key("ctrl-c"),
    ]);
  });

  test("a paste is one event, also when it arrives in pieces, and its line ends are not Enter", () => {
    expect(decode("\u001b[200~one\r", "\ntwo\u001b[20", "1~x")).toEqual([
      { kind: "paste", text: "one\ntwo" },
      { kind: "text", text: "x" },
    ]);
  });

  test("a letter cut in half between two chunks is put together", () => {
    const decoder = new KeyDecoder();
    const bytes = Buffer.from("名");
    expect(decoder.push(bytes.subarray(0, 1))).toEqual([]);
    expect(decoder.push(bytes.subarray(1))).toEqual([{ kind: "text", text: "名" }]);
  });

  test("Escape followed at once by typing is Escape and the typing", () => {
    expect(decode("\u001b/diff")).toEqual([key("escape"), { kind: "text", text: "/diff" }]);
    expect(decode("\u001b")).toEqual([key("escape")]);
  });

  test("the left button says where it is", () => {
    const mouse = (phase: "press" | "drag" | "release", y: number, x: number) => ({
      kind: "mouse" as const,
      phase,
      y,
      x,
    });
    expect(decode("\u001b[<0;10;5M\u001b[<32;12;6M\u001b[<0;12;6m")).toEqual([
      mouse("press", 4, 9),
      mouse("drag", 5, 11),
      mouse("release", 5, 11),
    ]);
  });

  test("the wheel scrolls, and other buttons and unknown codes do nothing", () => {
    expect(decode("\u001b[<64;10;5M\u001b[<65;10;5M\u001b[<2;10;5M\u001b[<2;10;5m\u001b[99~")).toEqual([
      key("wheel-up"),
      key("wheel-down"),
    ]);
  });

  test("Shift+Enter, Option+Enter and Ctrl+J start a new line", () => {
    expect(decode("\u001b[13;2u", "\u001b\r", "\n")).toEqual([key("newline"), key("newline"), key("newline")]);
  });
});

describe("writing a message", () => {
  test("moves and deletes by whole letters, words and lines", () => {
    expect(typed("ab👩‍👩‍👧", "backspace").text).toBe("ab");
    expect(typed("one two three", "word-left", "delete-word").text).toBe("one three");
    expect(typed("one\ntwo", "up", "end", "delete").text).toBe("onetwo");
    expect(typed("one\ntwo", "delete-line").text).toBe("one\n");
  });

  test("up brings earlier messages back, and never replaces one being written", () => {
    const state = { ...EMPTY_COMPOSER_STATE, history: ["first", "second"] };
    const up = applyKey(state, key("up"));
    expect(up.text).toBe("second");
    expect(applyKey(applyKey(up, key("up")), key("up")).text).toBe("first");
    expect(applyKey(up, key("down")).text).toBe("");
    expect(applyKey(applyKey(state, { kind: "text", text: "new" }), key("up")).text).toBe("new");
  });

  test("pasted text cannot bring control codes along", () => {
    const state = applyKey(EMPTY_COMPOSER_STATE, { kind: "paste", text: "\u001b[2Ja\tb\u0007\nc" });
    expect(state.text).toBe("a  b\nc");
  });

  test("backspace in an empty message takes the last file off", () => {
    const file = { name: "a.png", path: "/a.png", bytes: 1 };
    expect(applyKey({ ...EMPTY_COMPOSER_STATE, files: [file, file] }, key("backspace")).files).toHaveLength(1);
  });

  test("long text wraps and the cursor stays inside it", () => {
    const state = typed("abcdef名");
    expect(composerRows(state, 4)).toEqual({ rows: ["abcd", "ef名", ""], cursorY: 2, cursorX: 0 });
    expect(composerRows({ ...state, cursor: 4 }, 4)).toMatchObject({ cursorY: 1, cursorX: 0 });
  });
});

describe("menus", () => {
  test("a slash lists the commands and narrows them", () => {
    expect(commandEntries("/").length).toBeGreaterThan(5);
    expect(commandEntries("/di").map((entry) => entry.label)).toEqual(["/diff"]);
    expect(commandEntries("/diff the file")).toEqual([]);
    expect(commandEntries("1/2")).toEqual([]);
  });

  test("@ finds files, the name before the folder", () => {
    expect(fileQuery({ text: "look at @cl", cursor: 11 })).toEqual({ query: "cl", from: 8 });
    expect(fileQuery({ text: "me@home", cursor: 7 })).toBeNull();
    const labels = fileEntries(["cli/a.ts", "src/cli.ts", "src/b.ts"], "cli").map((entry) => entry.label);
    expect(labels).toEqual(["src/cli.ts", "cli/a.ts"]);
  });

  test("only a reply that is the build word is an order", () => {
    expect(readReply(" BUILD\n")).toEqual({ kind: "order", meaning: null, place: null });
    expect(readReply("BUILD: Add a login page.")).toEqual({
      kind: "order",
      meaning: "Add a login page.",
      place: null,
    });
    const place = "~/Desktop/todo app";
    expect(readReply(`BUILD IN ${place}: A todo app.`)).toEqual({ kind: "order", meaning: "A todo app.", place });
    expect(readReply("OPEN ~/Downloads")).toEqual({ kind: "open", place: "~/Downloads" });
    expect(readReply("I need your files first.\nOPEN ~/Downloads")).toEqual({ kind: "open", place: "~/Downloads" });
    expect(readReply("GO ~/Projects/shop")).toEqual({ kind: "go", place: "~/Projects/shop" });
    // What may still become one of these words is not shown while it is written.
    expect(["B", "BUI", "BUILD: a", "OPEN ~"].map(visibleText)).toEqual([null, null, null, null]);
    expect(visibleText("But yes")).toBe("But yes");
    expect(readReply("BUILD is the word I use for orders.").kind).toBe("answer");
    expect(readReply("I can build that. Shall I?").kind).toBe("answer");
  });
});

describe("files handed over", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "conductor-chat-")));
  const project = join(root, "project");
  mkdirSync(project);
  const path = join(root, "my sketch.png");
  writeFileSync(path, "picture");
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("dropped files are recognised, escaped or quoted, and ordinary text is not", () => {
    expect(droppedPaths(`${path.replaceAll(" ", "\\ ")} `, project)).toEqual([path]);
    expect(droppedPaths(`'${path}' "${path}"`, project)).toEqual([path, path]);
    expect(droppedPaths("/not/there.png", project)).toBeNull();
    expect(droppedPaths("fix the login page", project)).toBeNull();
    expect(droppedPaths("../my sketch.png", project)).toBeNull();
  });

  test("a kept file keeps what was handed over, whatever happens to the original", async () => {
    const kept = keepOwnerFile(project, path);
    writeFileSync(path, "changed later");
    expect(kept.name).toBe("my sketch.png");
    expect(isImageFile(kept)).toBe(true);
    expect(await Bun.file(kept.path).text()).toBe("picture");
    expect(kept.path.startsWith(project)).toBe(false);
  });

  test("a long paste becomes a file", async () => {
    const kept = keepPastedText(project, "line\n".repeat(50), 1);
    expect(kept.name).toBe("pasted-1.txt");
    expect((await Bun.file(kept.path).text()).split("\n")).toHaveLength(51);
  });

  test("a folder and a missing file are refused", () => {
    expect(() => keepOwnerFile(project, project)).toThrow("not a file");
    expect(() => keepOwnerFile(project, join(root, "none"))).toThrow();
  });
});

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -3,3 +3,4 @@ export
 const keep = 1;
-const count = first;
+const count = second;
+const extra = 3;
 done();
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/logo.png b/logo.png
new file mode 100644
Binary files /dev/null and b/logo.png differ
`;

describe("the changes view", () => {
  const files = parseDiff(DIFF);
  const changes = { title: "Add a login page", files, ref: "abc", isOpen: false };
  const options = { width: 120, height: 30, isColor: false, beat: 0, fileOffset: 0, rowOffset: 0 };
  const finding = { ruleId: "CTS-1", file: "src/a.ts", line: 5, message: "name this number", fixRecipe: "" };

  test("reads changed, deleted and binary files with their line numbers", () => {
    expect(
      files.map(({ path, kind, addedCount, removedCount, isBinary }) => ({
        path,
        kind,
        addedCount,
        removedCount,
        isBinary,
      })),
    ).toEqual([
      { path: "src/a.ts", kind: "changed", addedCount: 2, removedCount: 1, isBinary: false },
      { path: "gone.txt", kind: "deleted", addedCount: 0, removedCount: 1, isBinary: false },
      { path: "logo.png", kind: "added", addedCount: 0, removedCount: 0, isBinary: true },
    ]);
    expect(files[0]?.lines.map((line) => [line.kind, line.number])).toEqual([
      ["gap", 3],
      ["same", 3],
      ["removed", 4],
      ["added", 4],
      ["added", 5],
      ["same", 6],
    ]);
  });

  test("a broken rule is written under the line that breaks it", () => {
    const [file] = files;
    if (!file) throw new Error("no file");
    const rows = codeRows(file, [finding], { width: 60, isColor: false });
    const offset = rows.findIndex((row) => row.includes("extra"));
    expect(rows[offset + 1]).toContain("╰ ! name this number");
    expect(rows.find((row) => row.includes("−"))).toMatch(/^ +− /);
  });

  test("the line of files ends at the rules", () => {
    const clean = drawChanges(changes, { state: "checked", findings: [] }, options).join("\n");
    expect(clean).toContain("◉  Follows Conductor's rules");
    expect(clean).toContain("┣ ✓ ❯ src/a.ts");
    const broken = drawChanges(changes, { state: "checked", findings: [finding] }, options).join("\n");
    expect(broken).toContain("1 rule problem");
    expect(broken).toContain("┣ ! ❯ src/a.ts");
    expect(drawChanges(changes, { state: "failed", reason: "no check" }, options).join("\n")).toContain("Not checked");
  });

  test.each([40, 80, 100, 180])("fits a terminal of %i columns", (width) => {
    for (const isColor of [true, false]) {
      const lines = drawChanges(changes, { state: "checked", findings: [finding] }, { ...options, width, isColor });
      expect(lines.length).toBeLessThanOrEqual(options.height);
      for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
    }
  });
});

describe("the chat screen", () => {
  const order: IdeaSnapshot = {
    title: "Add a login page",
    state: "working",
    elapsedMs: 60_000,
    steps: [
      { title: "Create the table", state: "done", workedMs: 1000, fixes: [] },
      { title: "Build the form", state: "coding", workedMs: 1000, fixes: [] },
    ],
    now: "Edited form.ts",
    events: [],
    summary: null,
    refusal: null,
  };
  const empty: ChatSnapshot = {
    project: "my-app",
    base: "main",
    model: "savant",
    messages: [],
    orders: new Map(),
    lastTitle: null,
    composerState: EMPTY_COMPOSER_STATE,
    menuList: null,
    noticeText: null,
    busyText: null,
    answerText: null,
    answerState: EMPTY_ANSWER_STATE,
    workTexts: new Map(),
    toolRequest: null,
    isStopped: false,
    scrollOffset: 0,
  };
  const message = { id: "1", author: "owner" as const, body: "Add a login page", task_id: "t1", created_at: 1 };
  const active: ChatSnapshot = {
    ...empty,
    messages: [message, { ...message, id: "2", task_id: "t2" }],
    orders: new Map([
      ["t1", order],
      ["t2", { ...order, title: "Make it green", state: "planning", steps: [], now: null }],
    ]),
  };
  const options = { width: 90, height: 30, isColor: false, beat: 0 };
  const textOf = (snapshot: ChatSnapshot, changed = {}) =>
    drawChat(snapshot, { ...options, ...changed }).lines.join("\n");

  test("opens with a question to the owner and the cursor in the box", () => {
    const { lines, cursor } = drawChat(empty, options);
    expect(lines).toHaveLength(options.height);
    expect(lines.join("\n")).toContain("What should I do?");
    expect(lines[cursor.y]?.slice(0, cursor.x)).toBe(" │ ❯ ");
  });

  test("the open order is drawn in full, the next one waits, and both have a rail", () => {
    const text = textOf(active);
    expect(text).toContain("┣ ✓  Create the table");
    expect(text).toContain("Edited form.ts");
    expect(text).toContain("step 2 of 2");
    expect(text).toMatch(/Make it green +planning/);
    expect(textOf({ ...active, isStopped: true })).toContain("stopped");
  });

  test("a long chat shows its end, and scrolling back shows its start", () => {
    const messages = Array.from({ length: 40 }, (_, index) => ({
      ...message,
      id: String(index),
      task_id: null,
      body: `Message ${index}.`,
    }));
    const snapshot = { ...empty, messages };
    expect(textOf(snapshot)).toContain("Message 39.");
    expect(textOf(snapshot)).not.toContain("Message 0.");
    expect(textOf({ ...snapshot, scrollOffset: 999 })).toContain("Message 0.");
  });

  test.each([41, 60, 90, 200])("fits a terminal of %i columns, and text cannot control it", (width) => {
    const body = "\u001b[2Jmake 名前 fit ".repeat(20);
    const composerState = { ...typed(body), files: [{ name: body, path: "/a", bytes: 5_000_000 }] };
    const menuList = { entries: [{ label: body, detail: body }], offset: 0, title: body };
    for (const snapshot of [
      { ...active, composerState, messages: [{ ...message, body, task_id: null }] },
      { ...active, composerState, menuList, noticeText: body },
    ]) {
      const { lines } = drawChat(snapshot, { ...options, width });
      for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
      expect(lines.join("\n").replaceAll("\n", "")).not.toMatch(/\p{Cc}/u);
    }
  });
});
