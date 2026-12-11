import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createRunWorktree,
  deleteRunWorktree,
  listWorktrees,
  reapOrphanWorktrees,
  reapWorktrees,
} from "#src/capabilities/runs/index.ts";
import { openDatabase } from "#src/shared/db.ts";
import {
  git,
  leftovers,
  NOW,
  reapAcrossTransitions,
  repo,
  seedCase,
  statusOf,
} from "#test/worktree-reaper-fixtures.ts";

describe("the worktree reaper", () => {
  test("worktrees 0-11 are reaped across every terminal transition", async () => {
    await reapAcrossTransitions(0, 12);
  }, 120_000);

  test("a succeeded run whose step is still verifying keeps its worktree", () => {
    const root = repo();
    const caseData = seedCase(root);
    const kept = createRunWorktree(caseData.db, { root, planId: caseData.planId, runId: caseData.runId, now: NOW });
    caseData.db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(caseData.runId);
    caseData.db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(caseData.stepId);
    expect(reapWorktrees(caseData.db, { root, now: NOW })).toBe(0);
    expect(reapOrphanWorktrees(caseData.db, { root, now: NOW })).toBe(0);
    expect(existsSync(kept.path)).toBe(true);
    // Verification finishes and the step blocks: now the directory is due.
    caseData.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(caseData.stepId);
    expect(reapWorktrees(caseData.db, { root, now: NOW })).toBe(1);
    expect(existsSync(kept.path)).toBe(false);
  }, 60_000);

  test("a hand-removed directory, a hand-deleted branch and a stale registration are success", () => {
    const root = repo();
    const first = seedCase(root);
    const dirGone = createRunWorktree(first.db, { root, planId: first.planId, runId: first.runId, now: NOW });
    first.db.query("UPDATE runs SET status = 'failed' WHERE id = ?").run(first.runId);
    rmSync(dirGone.path, { recursive: true, force: true });
    expect(existsSync(dirGone.path)).toBe(false);
    expect(deleteRunWorktree(first.db, { root, runId: first.runId, now: NOW, force: true })).toBe(true);
    expect(statusOf(first, "runs", first.runId)).toBe("failed");
    expect(leftovers(root).worktrees).toEqual([]);
    expect(listWorktrees(root).every((entry) => !entry.path.includes(join(".conductor", "worktrees")))).toBe(true);

    const second = seedCase(root);
    const branchGone = createRunWorktree(second.db, { root, planId: second.planId, runId: second.runId, now: NOW });
    second.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(second.stepId);
    git(root, ["worktree", "remove", "--force", branchGone.path]);
    git(root, ["branch", "-D", branchGone.branch]);
    expect(deleteRunWorktree(second.db, { root, runId: second.runId, now: NOW, force: true })).toBe(true);
    expect(existsSync(branchGone.path)).toBe(false);
    expect(leftovers(root).branches).toEqual([]);

    const third = seedCase(root);
    createRunWorktree(third.db, { root, planId: third.planId, runId: third.runId, now: NOW });
    third.db.query("UPDATE plans SET status = 'cancelled' WHERE id = ?").run(third.planId);
    const reaped = reapWorktrees(third.db, { root, now: NOW });
    expect(reaped).toBe(1);
    expect(deleteRunWorktree(third.db, { root, runId: third.runId, now: NOW, force: true })).toBe(false);
    expect(leftovers(root)).toEqual({ worktrees: [], branches: [] });
  }, 60_000);

  test("the startup sweep clears worktrees that no transition reached", () => {
    const root = repo();
    const db = openDatabase(":memory:");
    const base = git(root, ["rev-parse", "HEAD"]);
    for (let index = 0; index < 30; index++) {
      const path = join(root, ".conductor", "worktrees", "crashed", `run-${index}`);
      git(root, ["worktree", "add", "-q", "-b", `conductor/crashed-run-${index}`, path, base]);
      writeFileSync(join(path, "left.txt"), "left");
    }
    expect(leftovers(root).worktrees.length).toBe(30);
    const swept = reapOrphanWorktrees(db, { root, now: NOW });
    expect(swept).toBeGreaterThanOrEqual(30);
    const after = leftovers(root);
    expect(after.worktrees).toEqual([]);
    expect(after.branches).toEqual([]);
    const treesDir = join(root, ".conductor", "worktrees");
    expect(existsSync(treesDir) ? readdirSync(treesDir) : []).toEqual([]);
  }, 120_000);
});
