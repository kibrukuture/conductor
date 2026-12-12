import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  claimWorktree,
  createRunWorktree,
  deleteRunWorktree,
  listWorktrees,
  mergeRunWorktree,
} from "#src/capabilities/runs/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { worktreesDir } from "#src/shared/state-dir.ts";

const NOW = 1_700_000_000_000;

function git(cwd: string, args: string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${outcome.stderr.toString()}`);
  }
  return outcome.stdout.toString().trim();
}

function gitText(cwd: string, args: string[]): string | null {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return outcome.exitCode === 0 ? outcome.stdout.toString().trim() : null;
}

interface Repo {
  readonly dir: string;
  readonly base: string;
}

function repo(): Repo {
  const dir = mkdtempSync(join(tmpdir(), "conductor-worktree-"));
  git(dir, ["init", "-q"]);
  git(dir, ["checkout", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "conductor@local"]);
  git(dir, ["config", "user.name", "Conductor"]);
  writeFileSync(join(dir, "base.txt"), "base");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return { dir, base: git(dir, ["rev-parse", "HEAD"]) };
}

function write(target: string, path: string, content: string): void {
  const full = join(target, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commitIn(target: string, path: string, content: string, message = `edit ${path}`): string {
  write(target, path, content);
  git(target, ["add", "--", path]);
  git(target, ["commit", "-q", "-m", message]);
  return git(target, ["rev-parse", "HEAD"]);
}

interface SeedOptions {
  readonly runId: string;
  readonly acceptance?: unknown[];
  readonly stepStatus?: string;
  readonly runStatus?: string;
}

interface Seed {
  readonly db: Database;
  readonly stepId: string;
  readonly runId: string;
}

function seed(options: SeedOptions): Seed {
  const db = openDatabase(":memory:");
  const stepId = `st-${options.runId}`;
  const runId = `rn-${options.runId}`;
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws1', 'ws', '/tmp/ws', '{}', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES ('se1', 'ws1', 'opencode', 'rt1', 'auto', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES ('pl1', 'se1', 1, 'worktree', 'goal', 'active', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES (?, 'pl1', 1, ?, 'worktree step', 'does the thing', ?, '[]', ?, ?, ?)`,
  ).run(stepId, options.runId, JSON.stringify(options.acceptance ?? []), options.stepStatus ?? "running", NOW, NOW);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES (?, ?, 'se1', 1, ?, ?, ?)",
  ).run(runId, stepId, options.runStatus ?? "running", NOW, NOW);
  return { db, stepId, runId };
}

function addRun(db: Database, runId: string): Seed {
  const stepId = `st-${runId}`;
  const rowId = `rn-${runId}`;
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES (?, 'pl1', 1, ?, 'second step', 'does the thing', '[]', '[]', 'running', ?, ?)`,
  ).run(stepId, runId, NOW, NOW);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES (?, ?, 'se1', 1, 'running', ?, ?)",
  ).run(rowId, stepId, NOW, NOW);
  return { db, stepId, runId: rowId };
}

function failureKind(outcome: Awaited<ReturnType<typeof mergeRunWorktree>>): string {
  return outcome.merged ? "merged" : outcome.kind;
}

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  return Bun.spawnSync(["git", "-C", cwd, "merge-base", "--is-ancestor", ancestor, descendant]).exitCode === 0;
}

function statusOf(seedData: Seed): string {
  return mustExist(
    checkedRow(
      z.object({ status: z.string() }),
      seedData.db.query("SELECT status FROM steps WHERE id = ?").get(seedData.stepId),
    ),
    "row",
  ).status;
}

function runRow(seedData: Seed): {
  worktree_path: string | null;
  base_commit: string | null;
  result_commit: string | null;
} {
  return mustExist(
    checkedRow(
      z.object({
        worktree_path: z.string().nullable(),
        base_commit: z.string().nullable(),
        result_commit: z.string().nullable(),
      }),
      seedData.db.query("SELECT worktree_path, base_commit, result_commit FROM runs WHERE id = ?").get(seedData.runId),
    ),
    "row",
  );
}

function branchAt(root: string, branch: string, base: string): void {
  git(root, ["branch", branch, base]);
}

/** Commits to a branch without disturbing the root checkout. */
function commitOnBranch(root: string, branch: string, path: string, content: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "conductor-plan-"));
  if (gitText(root, ["rev-parse", "--verify", `refs/heads/${branch}`])) {
    git(root, ["worktree", "add", "-q", scratch, branch]);
  } else {
    git(root, ["worktree", "add", "-q", "-b", branch, scratch, "HEAD"]);
  }
  const sha = commitIn(scratch, path, content);
  git(root, ["worktree", "remove", "--force", scratch]);
  return sha;
}

describe("worktree isolation", () => {
  test("creates one worktree per run and records the claim", () => {
    const target = repo();
    const seedData = seed({ runId: "r1" });

    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });

    expect(worktree.path).toBe(join(worktreesDir(target.dir), "pl1", "rn-r1"));
    expect(existsSync(worktree.path)).toBe(true);
    expect(worktree.branch).toBe("conductor/pl1-run-rn-r1");
    expect(git(worktree.path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("conductor/pl1-run-rn-r1");
    expect(runRow(seedData)).toEqual({
      worktree_path: worktree.path,
      base_commit: target.base,
      result_commit: null,
    });
    expect(listWorktrees(target.dir).some((entry) => realpathSync(entry.path) === realpathSync(worktree.path))).toBe(
      true,
    );
    expect(() =>
      createRunWorktree(seedData.db, { root: target.dir, planId: "pl1", runId: seedData.runId, now: NOW }),
    ).toThrow("already has");
  });

  test("refuses the same worktree for a second live run", () => {
    const target = repo();
    const seedData = seed({ runId: "r1" });
    const second = addRun(seedData.db, "r2");
    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });

    expect(claimWorktree(seedData.db, second.runId, worktree.path, target.base, NOW)).toBe(false);
    expect(() =>
      seedData.db.query("UPDATE runs SET worktree_path = ? WHERE id = ?").run(worktree.path, second.runId),
    ).toThrow();

    const other = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl2",
      runId: second.runId,
      now: NOW,
    });
    expect(other.path).not.toBe(worktree.path);
    expect(existsSync(other.path)).toBe(true);
  });

  test("a fast-forward merge lands only after acceptance passes", async () => {
    const target = repo();
    const seedData = seed({ runId: "r1", acceptance: [{ kind: "command", command: "test -f src/a.ts" }] });
    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    const commit = commitIn(worktree.path, "src/a.ts", "a");

    const outcome = await mergeRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    expect(outcome).toEqual({ merged: true, commit, kind: "fast_forward" });
    expect(git(target.dir, ["rev-parse", "conductor/pl1"])).toBe(commit);
    expect(git(target.dir, ["show", "conductor/pl1:src/a.ts"])).toBe("a");
    expect(runRow(seedData).result_commit).toBe(commit);
  });

  test("failed acceptance leaves the plan branch untouched and blocks the step", async () => {
    const target = repo();
    const seedData = seed({
      runId: "r1",
      acceptance: [{ kind: "command", command: "false" }],
      stepStatus: "verifying",
    });
    branchAt(target.dir, "conductor/pl1", target.base);
    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    commitIn(worktree.path, "src/a.ts", "a");

    const outcome = await mergeRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    expect(outcome.merged).toBe(false);
    expect(failureKind(outcome)).toBe("acceptance");
    expect(git(target.dir, ["rev-parse", "conductor/pl1"])).toBe(target.base);
    expect(existsSync(worktree.path)).toBe(true);
    expect(statusOf(seedData)).toBe("blocked");
    expect(runRow(seedData).result_commit).toBeNull();
  });

  test("diverged history rebases onto the plan branch and keeps both changes", async () => {
    const target = repo();
    const seedData = seed({ runId: "r1" });
    branchAt(target.dir, "conductor/pl1", target.base);
    const planCommit = commitOnBranch(target.dir, "conductor/pl1", "src/b.ts", "b");
    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    commitIn(worktree.path, "src/a.ts", "a");

    const outcome = await mergeRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    expect(outcome.merged).toBe(true);
    expect(outcome.merged ? outcome.kind : "not merged").toBe("rebase");
    expect(git(target.dir, ["show", "conductor/pl1:src/a.ts"])).toBe("a");
    expect(git(target.dir, ["show", "conductor/pl1:src/b.ts"])).toBe("b");
    expect(isAncestor(target.dir, planCommit, "conductor/pl1")).toBe(true);
  });

  test("a rebase conflict is refused, the branch keeps its commit and the worktree survives", async () => {
    const target = repo();
    const seedData = seed({ runId: "r1", stepStatus: "verifying" });
    branchAt(target.dir, "conductor/pl1", target.base);
    const planCommit = commitOnBranch(target.dir, "conductor/pl1", "src/shared.txt", "plan");
    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    commitIn(worktree.path, "src/shared.txt", "run");

    const outcome = await mergeRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    expect(outcome.merged).toBe(false);
    expect(failureKind(outcome)).toBe("conflict");
    expect(git(target.dir, ["rev-parse", "conductor/pl1"])).toBe(planCommit);
    expect(git(target.dir, ["show", "conductor/pl1:src/shared.txt"])).toBe("plan");
    expect(existsSync(worktree.path)).toBe(true);
    expect(git(worktree.path, ["status", "--porcelain"])).toBe("");
    expect(statusOf(seedData)).toBe("blocked");
  });

  test("a dirty worktree is refused before any branch update", async () => {
    const target = repo();
    const seedData = seed({ runId: "r1" });
    branchAt(target.dir, "conductor/pl1", target.base);
    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    commitIn(worktree.path, "src/a.ts", "a");
    write(worktree.path, "src/uncommitted.ts", "nope");

    const outcome = await mergeRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    expect(outcome.merged).toBe(false);
    expect(failureKind(outcome)).toBe("dirty");
    expect(git(target.dir, ["rev-parse", "conductor/pl1"])).toBe(target.base);
    expect(runRow(seedData).result_commit).toBeNull();
  });

  test("a checked-out plan branch is never moved", async () => {
    const target = repo();
    const seedData = seed({ runId: "r1" });
    branchAt(target.dir, "conductor/pl1", target.base);
    const scratch = mkdtempSync(join(tmpdir(), "conductor-checkout-"));
    git(target.dir, ["worktree", "add", "-q", scratch, "conductor/pl1"]);
    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    commitIn(worktree.path, "src/a.ts", "a");

    const outcome = await mergeRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    expect(outcome.merged).toBe(false);
    expect(failureKind(outcome)).toBe("moved");
    expect(git(target.dir, ["rev-parse", "conductor/pl1"])).toBe(target.base);
    git(target.dir, ["worktree", "remove", "--force", scratch]);
    rmSync(scratch, { recursive: true, force: true });
  });

  test("a live worktree cannot be removed; a finished one is removed and released", () => {
    const target = repo();
    const seedData = seed({ runId: "r1" });
    const worktree = createRunWorktree(seedData.db, {
      root: target.dir,
      planId: "pl1",
      runId: seedData.runId,
      now: NOW,
    });
    expect(() => deleteRunWorktree(seedData.db, { root: target.dir, runId: seedData.runId, now: NOW })).toThrow(
      "force removes it",
    );

    seedData.db.query("UPDATE runs SET status = 'succeeded', updated_at = ? WHERE id = ?").run(NOW, seedData.runId);
    expect(deleteRunWorktree(seedData.db, { root: target.dir, runId: seedData.runId, now: NOW })).toBe(true);
    expect(existsSync(worktree.path)).toBe(false);
    expect(runRow(seedData).worktree_path).toBeNull();
    expect(deleteRunWorktree(seedData.db, { root: target.dir, runId: seedData.runId, now: NOW })).toBe(false);
  });
});
