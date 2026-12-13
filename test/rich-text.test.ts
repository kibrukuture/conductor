import { expect, test } from "bun:test";
import { drawAnswerState } from "#src/app/answer/answer-frame.ts";
import { type AnswerState, applyUpdate, EMPTY_ANSWER_STATE, workText } from "#src/app/answer/answer-state.ts";
import { drawRichText, withoutMarks } from "#src/app/answer/rich-text.ts";
import { unwrappedText } from "#src/app/chat/text-marker.ts";
import type { AgentUpdate } from "#src/runtime/runtime/types.ts";

const plainText = (body: string, width: number) => drawRichText(body, width, true).map((line) => Bun.stripANSI(line));

test("tables, lists, links and code are drawn, and no line is wider than the screen", () => {
  const codeText = `const a = "${"b".repeat(90)}";`;
  const body = `# Title\n| A | B |\n|---|--:|\n| **x** | 1 |\n\n- one\n- two\n\n\`\`\`ts\n${codeText}\n\`\`\`\nsee https://bun.com now`;
  const lines = plainText(body, 40);
  expect(lines.every((line) => Bun.stringWidth(line) <= 40)).toBe(true);
  expect(lines).toContain("│ x   │   1 │");
  expect(lines).toContain("  • one");
  expect(lines.join("")).toContain("b".repeat(30));
  expect(lines.at(-1)).toBe("see https://bun.com now");
  expect(drawRichText(body, 40, true).join("\n")).toContain("\u001b[35mconst");
  expect(drawRichText(body, 40, false).join("\n")).not.toContain("\u001b");
});

test("line breaks stay, styles do not run over, and control codes are gone", () => {
  expect(plainText("one\ntwo\n\nthree", 40)).toEqual(["one", "two", "", "three"]);
  const lines = drawRichText("**long bold text that goes over two lines** end", 30, true);
  expect(lines[1]).toStartWith("\u001b[1m");
  expect(lines[0]).toEndWith("\u001b[0m");
  expect(drawRichText("a\u001b[2Jb\u0007\u202ec", 30, true).join("")).toBe("abc\u001b[0m");
});

test("marked text of an answer is copied without the breaks of the screen", () => {
  const body = "Use **Bun** for `this` job because it is fast.";
  const bodies = [body, withoutMarks(body)];
  expect(unwrappedText("Use Bun for this job\nbecause it is", bodies)).toBe("Use Bun for this job because it is");
});

test("steps, notes and thinking are shown while they happen and counted at the end", () => {
  const events: readonly AgentUpdate[] = [
    { kind: "thought", text: "Two things to find." },
    { kind: "text", text: "Let me look." },
    { kind: "action", id: "1", tool: "read", text: "Searched the web: bun", state: "active" },
    { kind: "action", id: "1", tool: "read", text: "", state: "done" },
    { kind: "action", id: "2", tool: "read", text: "Read https://bun.com", state: "failed" },
    { kind: "todo", items: [{ text: "Find it", state: "done" }] },
    { kind: "thought", text: "Now I know." },
  ];
  const answerState = events.reduce<AnswerState>(applyUpdate, EMPTY_ANSWER_STATE);
  expect(drawAnswerState(answerState, { width: 60, isColor: false, beatSymbol: "◐" })).toEqual([
    " ┊  Two things to find.",
    " ┊  Let me look.",
    " ✓  Searched the web: bun",
    " ✗  Read https://bun.com",
    "    ☑ Find it",
    " ┊  Now I know.",
  ]);
  expect(workText(answerState, 4)).toBe("4s   1 web search");
  expect(workText(EMPTY_ANSWER_STATE, 4)).toBeNull();
});
