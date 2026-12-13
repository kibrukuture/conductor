import { describe, expect, test } from "bun:test";
import { LiveTerminal } from "#src/app/live/live-terminal.ts";
import { drawFrame, drawRail, durationText } from "#src/app/live/run-frame.ts";
import type { IdeaSnapshot, RunSnapshot, StepLine } from "#src/app/live/run-snapshot.ts";
import { readLastAction } from "#src/runtime/program/opencode-output.ts";

const OPTIONS = { width: 80, height: 60, isColor: false, beat: 0, hint: "Ctrl+C stops safely." };

function stepOf(title: string, state: StepLine["state"], fields: Partial<StepLine> = {}): StepLine {
  return { title, state, workedMs: 0, fixes: [], ...fields };
}

function ideaOf(fields: Partial<IdeaSnapshot> = {}): IdeaSnapshot {
  return {
    title: "Add a login page",
    state: "working",
    elapsedMs: 760_000,
    steps: [
      stepOf("Create the users table", "done", { workedMs: 130_000 }),
      stepOf("Build the login form", "done", { workedMs: 262_000, fixes: ["fix the 2 rule problems"] }),
      stepOf("Connect the form", "coding", { workedMs: 108_000 }),
      stepOf("Run the whole suite", "waiting"),
    ],
    now: "Edited src/login/submit.ts",
    events: [],
    summary: null,
    refusal: null,
    ...fields,
  };
}

const runOf = (...ideas: IdeaSnapshot[]): RunSnapshot => ({ project: "my-app", base: "main", now: 0, ideas });
const textOf = (idea: IdeaSnapshot, options = {}) => drawFrame(runOf(idea), { ...OPTIONS, ...options }).join("\n");

describe("the live screen", () => {
  test("draws the order, its steps, the loop of sent-back work and the merge as one line", () => {
    const lines = drawFrame(runOf(ideaOf()), OPTIONS).map((line) => line.trimEnd().replace(/ {3,}/g, "  "));
    expect(lines).toEqual([
      "",
      " ━━━●  Conductor  my-app  main",
      "",
      " ●  Add a login page  12m 40s",
      " ┃",
      " ┣ ✓  Create the users table  2m 10s",
      " ┃",
      " ┣ ✓  Build the login form  4m 22s",
      " ┃╲",
      " ┃ │  Sent back: fix the 2 rule problems",
      " ┃ │  Fixed, and all checks passed",
      " ┃╱",
      " ┃",
      " ┣ ◐  Connect the form  building  1m 48s",
      " ┃  Edited src/login/submit.ts",
      " ┊",
      " ┊ ○  Run the whole suite",
      " ┊",
      " ◎  Merge into main",
      "",
      " Ctrl+C stops safely.",
    ]);
  });

  test.each([40, 60, 80, 200])("no line is wider than a terminal of %i columns", (width) => {
    const long = "Make the very long 名前 title of this step fit on one line whatever it says ".repeat(3);
    const steps = [stepOf(long, "coding", { fixes: [long] }), stepOf(long, "stuck"), stepOf(long, "waiting")];
    const idea = ideaOf({ title: long, now: long, steps, events: [{ at: 0, kind: "bad", text: long }] });
    for (const isColor of [true, false]) {
      const lines = drawFrame(runOf(idea, idea), { ...OPTIONS, width, isColor });
      for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  test("a long plan keeps the active step in sight in a short terminal", () => {
    const steps = Array.from({ length: 30 }, (_, index) =>
      stepOf(`Step ${index + 1}.`, index < 17 ? "done" : index === 17 ? "fixing" : "waiting"),
    );
    const lines = drawFrame(runOf(ideaOf({ steps })), { ...OPTIONS, height: 18 });
    expect(lines.length).toBeLessThan(18);
    const text = lines.join("\n");
    expect(text).toContain("17 steps done");
    expect(text).toContain("Step 18.");
    expect(text).toContain("Edited src/login/submit.ts");
    expect(text).toContain("10 more to go");
    expect(text).toContain("Merge into main");
    expect(text).toContain("Ctrl+C stops safely.");
  });

  test("the rail shows the whole line in one row", () => {
    const railOf = (idea: IdeaSnapshot) => drawRail(idea, { width: 9, isColor: false });
    expect(railOf(ideaOf())).toBe("━━━━●┄┄┄◎");
    expect(railOf(ideaOf({ state: "merged" }))).toBe("━━━━━━━━◉");
    expect(railOf(ideaOf({ state: "planning", steps: [] }))).toBe("●┄┄┄┄┄┄┄◎");
  });

  test("trouble that belongs to no step is said until something newer happens", () => {
    const lost = { at: 1, kind: "bad" as const, text: "Lost the agent; trying again by itself" };
    expect(textOf(ideaOf({ events: [lost] }))).toContain("!  Lost the agent");
    expect(textOf(ideaOf({ events: [lost, { at: 2, kind: "good", text: "The agent is back" }] }))).not.toContain(
      "Lost",
    );
  });

  test("text from the agent cannot control the terminal", () => {
    const text = textOf(ideaOf({ title: "a\u001b[2Jb\u001b]0;evil\u0007c", now: "x\r\ny\u0008‮z" }));
    for (const control of ["\u001b", "\u0007", "\u0008", "\r", "\u202e"]) expect(text).not.toContain(control);
    expect(text).toContain("abc");
    expect(text).toContain("x y z");
  });

  test("a merged idea ends in a summary", () => {
    const steps = ideaOf().steps.map((step) => ({ ...step, state: "done" as const }));
    const summary = { goal: "People can log in.", changedPaths: ["src/login.ts"], checkCount: 5 };
    const text = textOf(ideaOf({ state: "merged", now: null, steps, summary }));
    expect(text).toContain("◉  Merged into main");
    expect(text).toContain("People can log in.");
    expect(text).toContain("5 step checks passed");
    expect(text).toContain("1, all solved without you");
    expect(text).toContain("src/login.ts");
    expect(text).not.toContain("Edited");
  });

  test("an order that cannot be done says why", () => {
    const text = textOf(
      ideaOf({ state: "cancelled", steps: [], now: null, refusal: "One test wants 4, the other 5." }),
    );
    expect(text).toContain("Not done");
    expect(text).toContain("One test wants 4, the other 5.");
    expect(text).not.toContain("Cancelled");
  });

  test("other ideas keep one line each, and the open one is drawn in full", () => {
    const lines = drawFrame(runOf(ideaOf({ title: "First", state: "merged", now: null }), ideaOf()), OPTIONS);
    expect(lines.filter((line) => line.includes("First"))).toHaveLength(1);
    expect(lines.join("\n")).toContain("Add a login page");
  });

  test("durations read naturally", () => {
    expect([900, 59_000, 60_000, 3_599_000, 3_660_000].map(durationText)).toEqual([
      "0s",
      "59s",
      "1m 00s",
      "59m 59s",
      "1h 01m",
    ]);
  });
});

test("the terminal is given back, once", () => {
  const writes: string[] = [];
  const terminal = new LiveTerminal({ columns: 80, rows: 24, write: (text) => writes.push(text) });
  terminal.close();
  expect(writes).toEqual([]);
  terminal.draw(["a", "b"]);
  terminal.draw(["c"]);
  terminal.close();
  terminal.close();
  const text = writes.join("");
  expect(text.split("\u001b[?1049h")).toHaveLength(2);
  expect(text.split("\u001b[?1049l")).toHaveLength(2);
  expect(text.endsWith("\u001b[?25h\u001b[?1049l")).toBe(true);
});

describe("the agent's last action", () => {
  const lineOf = (tool: string, input: Record<string, string>, timestamp: number) =>
    JSON.stringify({ type: "tool_use", timestamp, part: { tool, state: { status: "completed", input, output: "x" } } });
  const inWorktree = (path: string) => `/h/.local/state/conductor/worktrees/app-0123456789abcdef/plan1/run1/${path}`;

  test("is the newest finished tool, with paths as the owner knows them", () => {
    const output = [
      lineOf("read", { path: inWorktree("src/a.ts") }, 1),
      lineOf("edit", { path: inWorktree("src/b.ts") }, 2),
      '{"type":"text","part":{}}',
      '{"type":"tool_use","cut off',
    ].join("\n");
    expect(readLastAction(output)).toEqual({ text: "Edited src/b.ts", at: 2 });
  });

  test("names the command, and never guesses about an unknown tool", () => {
    const command = `bun test ${inWorktree("tests/a.test.ts")}`;
    expect(readLastAction(lineOf("shell", { command }, 3))?.text).toBe("Ran bun test tests/a.test.ts");
    expect(readLastAction(lineOf("grep", { path: "/p", pattern: "x" }, 3))?.text).toBe("Searched the code: x");
    expect(readLastAction(lineOf("diagram", {}, 3))?.text).toBe("Used diagram");
    expect(readLastAction("")).toBeNull();
  });
});
