import { describe, expect, test } from "bun:test";
import { composePrompt, estimateTokens, redactSecrets } from "#src/agent/prompt.ts";

const INPUT = {
  goal: "Ship the lease fix",
  step: { key: "s1", title: "Fix the race", description: "Remove the double acquire." },
  acceptance: [
    { kind: "command" as const, command: "bun test test/leases.test.ts", expectedExit: 0 },
    { kind: "file" as const, path: "src/leases.ts", contains: "withLease" },
  ],
  constraints: ["No force push."],
  context: {
    taskBody: "Linear ABC-1: leases can double acquire",
    files: [{ path: "src/leases.ts", content: "export function withLease() {}" }],
    neighborSteps: [{ key: "s0", title: "setup", status: "done" }],
  },
  notDo: ["Do not touch the scheduler."],
  verification: { command: "bun test test/leases.test.ts", expected: "exit 0" },
};

describe("prompt composer", () => {
  test("emits the sections in the documented order and ends with verification", () => {
    const prompt = composePrompt(INPUT, { tokenBudget: 12_000 });
    const order = [
      "## Goal",
      "## Current step",
      "## Acceptance criteria",
      "## Constraints",
      "## Relevant context",
      "## Previous attempt",
      "## What not to do",
      "## Verification",
    ];
    const indexes = order.map((section) => prompt.text.indexOf(section));
    for (const index of indexes) expect(index).toBeGreaterThanOrEqual(0);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(prompt.text).toContain("Expected: exit 0");
    expect(prompt.text).toContain("Run it yourself before finishing");
    expect(prompt.text).toContain("bun test test/leases.test.ts");
    expect(prompt.sections.map((s) => s.name)).toEqual([
      "Goal",
      "Current step",
      "Acceptance criteria",
      "Constraints",
      "Relevant context",
      "Previous attempt",
      "What not to do",
      "Verification",
    ]);
  });

  test("delta mode keeps only what changed", () => {
    const prompt = composePrompt(INPUT, { tokenBudget: 12_000, delta: true });
    expect(prompt.text).not.toContain("## Goal");
    expect(prompt.text).not.toContain("## Constraints");
    expect(prompt.text).toContain("## Current step");
    expect(prompt.text).toContain("## Acceptance criteria");
    expect(prompt.text).toContain("## Verification");
    expect(prompt.sections.map((s) => s.name)).toEqual([
      "Current step",
      "Acceptance criteria",
      "Relevant context",
      "What not to do",
      "Verification",
    ]);
  });

  test("every prompt asks the agent to run the verification itself", () => {
    const prompt = composePrompt(INPUT, { tokenBudget: 12_000 });
    expect(prompt.text).toContain("Run it yourself before finishing");
  });

  test("deliberate mode adds a working discipline, not a restated plan", () => {
    const prompt = composePrompt(INPUT, { tokenBudget: 12_000, delta: true, deliberate: true });
    expect(prompt.text).toContain("write a 2-3 line approach before editing");
    expect(prompt.text).toContain("review your diff and test edge cases");
    expect(prompt.text).not.toContain("## Goal");
    const concise = composePrompt(INPUT, { tokenBudget: 12_000, delta: true });
    expect(concise.text).not.toContain("write a 2-3 line approach");
  });

  test("delta mode drops an empty previous attempt but keeps a real one", () => {
    const empty = composePrompt(INPUT, { tokenBudget: 12_000, delta: true });
    expect(empty.text).not.toContain("## Previous attempt");
    const failing = composePrompt(
      { ...INPUT, previousAttempt: { summary: "test failed", exitCode: 1, outputTail: "boom" } },
      { tokenBudget: 12_000, delta: true },
    );
    expect(failing.text).toContain("## Previous attempt");
    expect(failing.text).toContain("boom");
  });

  test("includes the previous attempt with its failure output", () => {
    const prompt = composePrompt(
      {
        ...INPUT,
        previousAttempt: { summary: "test failed", exitCode: 1, outputTail: "expected 1 got 2", diff: "-a\n+b" },
      },
      { tokenBudget: 12_000 },
    );
    expect(prompt.text).toContain("test failed");
    expect(prompt.text).toContain("expected 1 got 2");
    expect(prompt.text).toContain("-a");
  });

  test("respects the token budget by truncating long context", () => {
    const long = "x".repeat(100_000);
    const prompt = composePrompt(
      { ...INPUT, context: { files: [{ path: "big.ts", content: long }] } },
      { tokenBudget: 2_000 },
    );
    expect(prompt.tokens).toBeLessThan(4_000);
    expect(prompt.text).toContain("[...truncated]");
    expect(prompt.text).toContain("## Verification");
  });

  test("redacts secrets and never includes them", () => {
    const secret = "sk-abcdefghijklmnop";
    const prompt = composePrompt(
      { ...INPUT, context: { taskBody: `token ${secret} and ghp_abcdefghijklmnop` } },
      { tokenBudget: 12_000, secrets: [secret] },
    );
    expect(prompt.isRedacted).toBe(true);
    expect(prompt.text).not.toContain(secret);
    expect(prompt.text).not.toContain("ghp_abcdefghijklmnop");
    expect(prompt.text).toContain("[REDACTED]");
  });

  test("redaction keeps the key name for key=value pairs", () => {
    const result = redactSecrets("api_key=supersecretvalue");
    expect(result.text).toContain("api_key");
    expect(result.text).not.toContain("supersecretvalue");
  });

  test("estimates tokens from characters", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("a".repeat(401))).toBe(101);
  });
});
