import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  createRunWorktree,
  deleteRunWorktree,
  listWorktrees,
  mergeRunWorktree,
  reapWorktrees,
} from "#src/capabilities/runs/index.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { isInside, worktreesDir } from "#src/shared/state-dir.ts";

export const NOW = 1_700_000_000_000;

export function git(cwd: string, args: readonly string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${outcome.stderr.toString()}`);
  return outcome.stdout.toString().trim();
}

export function repo(): string {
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

export function commitFile(cwd: string, path: string, text: string): string {
  mkdirSync(join(cwd, path, ".."), { recursive: true });
  writeFileSync(join(cwd, path), text);
  git(cwd, ["add", "--", path]);
  git(cwd, ["commit", "-q", "-m", `edit ${path}`]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

export interface Case {
  readonly db: Database;
  readonly root: string;
  readonly planId: string;
  readonly stepId: string;
  readonly runId: string;
}

export function seedCase(root: string): Case {
  const db = openDatabase(":memory:");
  const suffix = `c${crypto.randomUUID().slice(0, 8)}`;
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

export function statusOf(caseData: Case, table: "runs" | "steps" | "plans", id: string): string {
  return (
    checkedRow(z.object({ status: z.string() }), caseData.db.query(`SELECT status FROM ${table} WHERE id = ?`).get(id))
      ?.status ?? ""
  );
}

export function leftovers(root: string): { worktrees: string[]; branches: string[] } {
  const worktrees = listWorktrees(root)
    .map((entry) => entry.path)
    .filter((path) => isInside(worktreesDir(root), path));
  const branches = git(root, ["branch", "--list", "conductor/*-run-*"])
    .split("\n")
    .map((line) => line.replace("*", "").trim())
    .filter(Boolean);
  return { worktrees, branches };
}

export function advancePlanBranch(root: string, planId: string, path: string, text: string): void {
  const branch = `conductor/${planId}`;
  const temp = mkdtempSync(join(tmpdir(), "conductor-plan-"));
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["branch", "-f", branch, base]);
  git(root, ["worktree", "add", "-q", temp, branch]);
  commitFile(temp, path, text);
  git(root, ["worktree", "remove", "--force", temp]);
}

/**
 * Runs `count` worktrees, starting at `first`, through the six terminal
 * transitions in one fresh repository, reaping each, then checks nothing is
 * left. The 24-worktree scale proof is split across two test files so the
 * halves run at the same time; each transition still repeats in each half.
 */
export async function reapAcrossTransitions(first: number, count: number): Promise<void> {
  const root = repo();
  for (let index = first; index < first + count; index++) {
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
  const treesDir = worktreesDir(root);
  expect(existsSync(treesDir) ? readdirSync(treesDir).filter((name) => name !== "node_modules") : []).toEqual([]);
}
