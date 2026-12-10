import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRunWorktree,
  deleteRunWorktree,
  listWorktrees,
  mergeRunWorktree,
  reapOrphanWorktrees,
  reapWorktrees,
} from "#src/capabilities/runs/index.ts";
import { row } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;
const COUNT = 24;

function git(cwd: string, args: readonly string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${outcome.stderr.toString()}`);
  return outcome.stdout.toString().trim();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "conductor-reaper-"));
  git(dir, ["init", "-q"]);
  git(dir, ["checkout", "-q", "-b", "master"]);
  git(dir, ["config", "user.email", "conductor@local"]);
  git(dir, ["config", "user.name", "Conductor"]);
  writeFileSync(join(dir, ".gitignore"), ".conductor/\n");
  writeFileSync(join(dir, "base.txt"), "base\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return dir;
}

function commitFile(cwd: string, path: string, text: string): string {
  mkdirSync(join(cwd, path, ".."), { recursive: true });
  writeFileSync(join(cwd, path), text);
  git(cwd, ["add", "--", path]);
  git(cwd, ["commit", "-q", "-m", `edit ${path}`]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

interface Case {
  readonly db: Database;
  readonly root: string;
  readonly planId: string;
  readonly stepId: string;
  readonly runId: string;
}

let sequence = 0;

function seedCase(root: string): Case {
  const db = openDatabase(":memory:");
  sequence += 1;
  const suffix = `c${sequence}`;
  const planId = `pl-${suffix}`;
  const stepId = `st-${suffix}`;
  const runId = `rn-${suffix}`;
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES (?, 'ws', ?, '{}', ?, ?)",
  ).run(`ws-${suffix}`, root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES (?, ?, 'opencode', 'rt', 'auto', ?, ?)",
  ).run(`se-${suffix}`, `ws-${suffix}`, NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES (?, ?, 1, 'iso', 'goal', 'active', ?, ?)",
  ).run(planId, `se-${suffix}`, NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES (?, ?, 1, ?, 'step', 'does it', '[]', '[]', 'running', ?, ?)`,
  ).run(stepId, planId, runId, NOW, NOW);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES (?, ?, ?, 1, 'running', ?, ?)",
  ).run(runId, stepId, `se-${suffix}`, NOW, NOW);
  return { db, root, planId, stepId, runId };
}

function statusOf(caseData: Case, table: "runs" | "steps" | "plans", id: string): string {
  return row<{ status: string }>(caseData.db.query(`SELECT status FROM ${table} WHERE id = ?`).get(id))?.status ?? "";
}

function leftovers(root: string): { worktrees: string[]; branches: string[] } {
  const worktrees = listWorktrees(root)
    .map((entry) => entry.path)
    .filter((path) => path.includes(join(".conductor", "worktrees")));
  const branches = git(root, ["branch", "--list", "conductor/*-run-*"])
    .split("\n")
    .map((line) => line.replace("*", "").trim())
    .filter(Boolean);
  return { worktrees, branches };
}

function advancePlanBranch(root: string, planId: string, path: string, text: string): void {
  const branch = `conductor/${planId}`;
  const temp = mkdtempSync(join(tmpdir(), "conductor-plan-"));
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["branch", "-f", branch, base]);
  git(root, ["worktree", "add", "-q", temp, branch]);
  commitFile(temp, path, text);
  git(root, ["worktree", "remove", "--force", temp]);
}

describe("the worktree reaper", () => {
  test(`${COUNT} worktrees are reaped across every terminal transition`, async () => {
    const root = repo();
    for (let index = 0; index < COUNT; index++) {
      const transition = index % 6;
      const caseData = seedCase(root);
      const worktree = createRunWorktree(caseData.db, {
        root,
        planId: caseData.planId,
        runId: caseData.runId,
        now: NOW,
      });
      expect(existsSync(worktree.path)).toBe(true);
      if (transition === 0) {
        commitFile(worktree.path, `own-${index}.txt`, `${index}`);
        const merged = await mergeRunWorktree(caseData.db, {
          root,
          planId: caseData.planId,
          runId: caseData.runId,
          now: NOW,
          verifyAcceptance: false,
        });
        expect(merged.merged).toBe(true);
        caseData.db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(caseData.runId);
        caseData.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(caseData.stepId);
      }
      if (transition === 1) {
        commitFile(worktree.path, "conflict.txt", `worktree ${index}`);
        advancePlanBranch(root, caseData.planId, "conflict.txt", `plan ${index}`);
        const merged = await mergeRunWorktree(caseData.db, {
          root,
          planId: caseData.planId,
          runId: caseData.runId,
          now: NOW,
          verifyAcceptance: false,
        });
        expect(merged.merged).toBe(false);
        caseData.db.query("UPDATE runs SET status = 'failed' WHERE id = ?").run(caseData.runId);
      }
      if (transition === 2) {
        commitFile(worktree.path, `own-${index}.txt`, `${index}`);
        caseData.db
          .query("UPDATE steps SET acceptance_json = ? WHERE id = ?")
          .run(JSON.stringify([{ kind: "command", command: "sh -c 'exit 1'" }]), caseData.stepId);
        const merged = await mergeRunWorktree(caseData.db, {
          root,
          planId: caseData.planId,
          runId: caseData.runId,
          now: NOW,
        });
        expect(merged.merged).toBe(false);
        caseData.db.query("UPDATE runs SET status = 'failed' WHERE id = ?").run(caseData.runId);
      }
      if (transition === 3) {
        caseData.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(caseData.stepId);
        expect(statusOf(caseData, "steps", caseData.stepId)).toBe("blocked");
      }
      if (transition === 4) {
        caseData.db.query("UPDATE plans SET status = 'paused' WHERE id = ?").run(caseData.planId);
      }
      if (transition === 5) {
        caseData.db.query("UPDATE plans SET status = 'cancelled' WHERE id = ?").run(caseData.planId);
      }
      const reaped = reapWorktrees(caseData.db, { root, now: NOW });
      expect({ index, reaped }).toEqual({ index, reaped: 1 });
      expect(existsSync(worktree.path)).toBe(false);
      expect(deleteRunWorktree(caseData.db, { root, runId: caseData.runId, now: NOW, force: true })).toBe(false);
    }
    const { worktrees, branches } = leftovers(root);
    expect(worktrees).toEqual([]);
    expect(branches).toEqual([]);
    expect(
      existsSync(join(root, ".conductor", "worktrees")) ? readdirSync(join(root, ".conductor", "worktrees")) : [],
    ).toEqual([]);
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
