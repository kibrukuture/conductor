import { describe, expect, test } from "bun:test";
import { type ExplorationRecord, judgeDogfoodOutcome } from "#src/capabilities/browser/index.ts";

const RECORDED: ExplorationRecord = {
  prompt: "find the banner",
  steps: [{ action: "read banner", detail: "blue banner" }],
  truncated: false,
  session: "ghcr.io/trycua/linux:24.04",
  canSatisfyAcceptance: false,
  durationMs: 12,
};

describe("exploration is evidence, never a verdict", () => {
  test("an exploration alone cannot satisfy acceptance", () => {
    const outcome = judgeDogfoodOutcome({ deterministic: null, exploration: RECORDED });
    expect(outcome.hasPassed).toBe(false);
    expect(outcome.reason).toContain("cannot satisfy acceptance");
  });

  test("a failed deterministic run stays failed even with an exploration", () => {
    const outcome = judgeDogfoodOutcome({
      deterministic: {
        ok: false,
        actions: [],
        captures: [],
        failure: "expectText: missing",
        durationMs: 3,
      },
      exploration: RECORDED,
    });
    expect(outcome.hasPassed).toBe(false);
    expect(outcome.reason).toContain("expectText: missing");
  });
});
