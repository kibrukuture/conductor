import { describe, expect, test } from "bun:test";
import { parseCompletion, parsePlanProposal } from "#src/agent/planner.ts";
import { TAPE_TEXT_LIMIT, tapeText } from "#src/capabilities/events/application/read-tape.ts";
import { turnSummary } from "#src/runtime/t3-cli.ts";

const LONG = "x".repeat(4000);

function fenced(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
}

describe("a planning reply longer than the old cap", () => {
  test("a 4000-character fenced proposal parses into a PlanProposal", () => {
    const proposal = {
      title: "Long plan",
      goal: LONG,
      steps: [
        {
          key: "one",
          title: "One",
          description: "One",
          acceptance: [{ kind: "command", command: "bun test test/one.test.ts" }],
          dependsOn: [],
        },
      ],
    };
    const parsed = parsePlanProposal(fenced(proposal));
    expect(parsed.title).toBe("Long plan");
    expect(parsed.goal.length).toBe(4000);
    expect(parsed.steps.length).toBe(1);
  });

  test("parseCompletion receives the full message and sees a late completion block", () => {
    const reason = "The goal is fully met. ".repeat(200);
    const message = `${LONG}\n${fenced({ complete: true, reason })}`;
    expect(message.length).toBeGreaterThan(2000);
    expect(parseCompletion(message)?.reason).toBe(reason);
  });

  test("the adapter payload carries the full text and its character count", () => {
    const payload = turnSummary(LONG);
    expect(payload.summary.length).toBe(4000);
    expect(payload.summaryChars).toBe(4000);
    expect(turnSummary(undefined)).toEqual({ summary: "turn completed", summaryChars: 14 });
  });

  test("the stored telemetry rendering is bounded without touching parser input", () => {
    const text = tapeText("turn_completed", { summary: LONG });
    expect(text.length).toBe(TAPE_TEXT_LIMIT + 1);
    expect(text.endsWith("…")).toBe(true);
    expect(tapeText("turn_completed", { summary: "short" })).toBe("short");
    expect(parsePlanProposal(`${LONG}\n${fenced({ title: "T", goal: "g", steps: [] })}`).goal).toBe("g");
  });

  test("a reply with no fence still fails as no fence", () => {
    expect(() => parsePlanProposal(LONG)).toThrow("no fenced json block found");
  });

  test("an opening fence with no closing fence reports truncation, not a missing fence", () => {
    const cut = '```json\n{"title": "Long plan", "goal": "cut';
    expect(() => parsePlanProposal(cut)).toThrow(/truncated before the closing fence/);
    expect(() => parsePlanProposal(cut)).not.toThrow(/no fenced json block found/);
  });

  test("a closed but malformed fence reports malformed JSON", () => {
    expect(() => parsePlanProposal('```json\n{"title": \n```')).toThrow(/malformed JSON/);
  });
});
