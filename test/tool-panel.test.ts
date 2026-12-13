import { afterEach, describe, expect, test } from "bun:test";
import { EMPTY_ANSWER_STATE } from "#src/app/answer/answer-state.ts";
import { type ChatSnapshot, drawChatWithTools } from "#src/app/chat/chat-frame.ts";
import { EMPTY_COMPOSER_STATE } from "#src/app/chat/composer.ts";
import type { KeyEvent } from "#src/app/chat/key-event.ts";
import { TextMarker } from "#src/app/chat/text-marker.ts";
import { ToolControl } from "#src/app/chat/tool-control.ts";
import { deleteToolDirs, mailSource, testToolbox } from "#test/tool-fixture.ts";

afterEach(deleteToolDirs);

const SNAPSHOT: ChatSnapshot = {
  project: "my-app",
  base: "main",
  model: "savant",
  messages: [{ id: "1", author: "owner", body: "Hello there", task_id: null, created_at: 1 }],
  orders: new Map(),
  lastTitle: null,
  composerState: EMPTY_COMPOSER_STATE,
  menuList: null,
  noticeText: null,
  busyText: null,
  answerState: EMPTY_ANSWER_STATE,
  answerText: null,
  workTexts: new Map(),
  toolRequest: null,
  isStopped: false,
  scrollOffset: 0,
};
const key = (name: Extract<KeyEvent, { kind: "key" }>["name"]): KeyEvent => ({ kind: "key", name });
const typed = (text: string): KeyEvent => ({ kind: "text", text });

async function controlWithMail() {
  const { toolbox, ...rest } = testToolbox();
  const control = new ToolControl(toolbox, () => undefined);
  await toolbox.add([mailSource, { ...mailSource, name: "locked" }]);
  const screen = (width = 150, height = 40) => {
    const toolRequest = control.request();
    const options = { width, height, isColor: false, beat: 0 };
    return drawChatWithTools({ ...SNAPSHOT, toolRequest }, control.view(), options);
  };
  return { toolbox, control, screen, textOf: () => screen().lines.join("\n"), ...rest };
}

describe("the toolbox beside the chat", () => {
  test("a wide window shows both, every row fits, and the message box stays the last thing", async () => {
    const { screen } = await controlWithMail();
    for (const width of [111, 130, 150, 220]) {
      const { lines, splitX } = screen(width);
      expect(lines).toHaveLength(40);
      expect(splitX).not.toBeNull();
      for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThan(width);
      const text = lines.join("\n");
      expect(text).toMatch(/Conductor .*my-app {2}main {2}savant ━+◉ {2}Toolbox +2 tools/);
      expect(text).toMatch(/Hello there.*●.*Web search/);
      expect(text).toMatch(/┣━━● Mail +2/);
      expect(text).toMatch(/┠┄┄◌ Locked +sign in/);
    }
  });

  test("a narrow window keeps the chat, and shows the toolbox when it is opened", async () => {
    const { control, screen } = await controlWithMail();
    expect(screen(90).lines.join("\n")).not.toContain("Toolbox");
    control.open();
    const { lines, cursor } = screen(90);
    expect(lines.join("\n")).toContain("Toolbox");
    expect(cursor).toBeNull();
    for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThan(90);
  });

  test("a low window says how many stops are hidden", async () => {
    const { toolbox, screen } = await controlWithMail();
    const names = Array.from({ length: 20 }, (_value, index) => ({ ...mailSource, name: `service-${index}` }));
    await toolbox.add(names);
    const text = screen(150, 24).lines.join("\n");
    expect(text).toMatch(/┊ {2}\d+ more/);
    expect(text).toContain("/tools");
  });

  test("marking text in the chat leaves the toolbox out", async () => {
    const { screen } = await controlWithMail();
    const marker = new TextMarker();
    const { lines, splitX } = screen();
    marker.draw(lines, splitX);
    const y = lines.findIndex((line) => line.includes("Hello there"));
    marker.handleMouse({ kind: "mouse", phase: "press", y, x: 4 });
    marker.handleMouse({ kind: "mouse", phase: "drag", y: y + 2, x: 20 });
    expect(marker.handleMouse({ kind: "mouse", phase: "release", y: y + 2, x: 20 })).toBe("Hello there");
  });
});

describe("the keys of the toolbox", () => {
  test("the owner opens a service and lets one tool run without asking", async () => {
    const { control, toolbox, textOf } = await controlWithMail();
    control.open();
    control.handleKey(key("enter"));
    expect(textOf()).toMatch(/✓ search/);
    expect(textOf()).toMatch(/\? send +asks first/);
    control.handleKey(key("down"));
    control.handleKey(typed(" "));
    expect(toolbox.list()[0]?.freeTools).toEqual(["mail_send"]);
    control.handleKey(key("escape"));
    control.handleKey(typed(" "));
    expect(toolbox.list()[0]?.isOn).toBe(false);
    expect(textOf()).toMatch(/○ Mail +off/);
    control.handleKey(key("escape"));
    expect(control.isOpen()).toBe(false);
  });

  test("a pasted address is added, a wrong one says what is missing, and removing asks twice", async () => {
    const { control, toolbox, textOf } = await controlWithMail();
    const names = () => toolbox.list().map(({ name }) => name);
    control.open();
    control.handleKey(typed("a"));
    for (const letter of "http://far.test") control.handleKey(typed(letter));
    control.handleKey(key("enter"));
    expect(textOf()).toContain("must start with https://");
    control.handleKey(key("escape"));
    control.handleKey({ kind: "paste", text: "https://mcp.notes.test/mcp" });
    while (!toolbox.list().some(({ name, state }) => name === "notes" && state === "ready")) await Bun.sleep(5);
    expect(textOf()).toMatch(/❯ ┣━━[●◐] Notes/);
    control.handleKey(typed("x"));
    expect(textOf()).toContain("x again removes Notes");
    control.handleKey(typed("x"));
    while (names().includes("notes")) await Bun.sleep(5);
    expect(names()).toEqual(["mail", "locked"]);
  });

  test("a tool that acts waits on the screen for the owner's answer", async () => {
    const { control, toolbox, textOf, calls } = await controlWithMail();
    const { signal } = new AbortController();
    const usePromise = toolbox.use("mail.mail_send", { to: "a@b.c", body: "See you at 8" }, signal);
    expect(textOf()).toContain("May I? Mail: send");
    expect(textOf()).toContain("See you at 8");
    expect(calls).toEqual([]);
    // Other keys change nothing.
    control.handleRequestKey(typed("k"));
    expect(control.request()).not.toBeNull();
    control.handleRequestKey(key("enter"));
    await usePromise;
    expect(calls).toHaveLength(1);
    expect(textOf()).not.toContain("May I?");
  });

  test("stopping the answer is a no", async () => {
    const { control, toolbox, calls } = await controlWithMail();
    const stopping = new AbortController();
    const usePromise = toolbox.use("mail.mail_send", {}, stopping.signal).catch(String);
    stopping.abort();
    expect(await usePromise).toContain("said no");
    const secondUsePromise = toolbox.use("mail.mail_send", {}, new AbortController().signal).catch(String);
    control.endAnswer();
    expect(await secondUsePromise).toContain("said no");
    expect(calls).toEqual([]);
  });
});
