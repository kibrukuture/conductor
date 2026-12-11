import { describe, test } from "bun:test";
import { reapAcrossTransitions } from "#test/worktree-reaper-fixtures.ts";

// The second half of the 24-worktree scale proof; the first half is in
// worktree-reaper.test.ts. Separate files run at the same time.
describe("the worktree reaper at scale", () => {
  test("worktrees 12-23 are reaped across every terminal transition", async () => {
    await reapAcrossTransitions(12, 12);
  }, 120_000);
});
