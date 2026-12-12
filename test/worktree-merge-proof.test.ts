import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createRunWorktree, deleteRunWorktree, mergeRunWorktree } from "#src/capabilities/runs/index.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function git(cwd: string, args: readonly string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${outcome.stderr.toString()}`);
  return outcome.stdout.toString().trim();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "conductor-merge-"));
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

interface Case {
  readonly db: Database;
  readonly planId: string;
  readonly stepId: string;
  readonly runId: string;
  readonly acceptance: unknown[];
}

let sequence = 0;

function seedCase(root: string, acceptance: unknown[]): Case {
  const db = openDatabase(":memory:");
  sequence += 1;
  const suffix = `m${sequence}`;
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
     VALUES (?, ?, 1, ?, 'step', 'does it', ?, '[]', 'running', ?, ?)`,
  ).run(stepId, planId, runId, JSON.stringify(acceptance), NOW, NOW);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES (?, ?, ?, 1, 'running', ?, ?)",
  ).run(runId, stepId, `se-${suffix}`, NOW, NOW);
  return { db, planId, stepId, runId, acceptance };
}

function commitFile(cwd: string, path: string, text: string): void {
  mkdirSync(join(cwd, path, ".."), { recursive: true });
  writeFileSync(join(cwd, path), text);
  git(cwd, ["add", "--", path]);
  git(cwd, ["commit", "-q", "-m", `edit ${path}`]);
}

function advancePlanBranch(root: string, planId: string, path: string, text: string): string {
  const branch = `conductor/${planId}`;
  const temp = mkdtempSync(join(tmpdir(), "conductor-plan-"));
  git(root, ["worktree", "add", "-q", temp, branch]);
  commitFile(temp, path, text);
  const head = git(temp, ["rev-parse", "HEAD"]);
  git(root, ["worktree", "remove", "--force", temp]);
  return head;
}

describe("the worktree merge proof", () => {
  test("a failing acceptance leaves the plan branch and the working tree unchanged", async () => {
    const root = repo();
    const base = git(root, ["rev-parse", "HEAD"]);
    const caseData = seedCase(root, [{ kind: "command", command: "sh -c 'exit 1'" }]);
    git(root, ["branch", `conductor/${caseData.planId}`, base]);
    const before = {
      head: git(root, ["rev-parse", "HEAD"]),
      tree: git(root, ["rev-parse", "HEAD^{tree}"]),
      status: git(root, ["status", "--porcelain"]),
      plan: git(root, ["rev-parse", `refs/heads/conductor/${caseData.planId}`]),
    };
    const worktree = createRunWorktree(caseData.db, {
      root,
      planId: caseData.planId,
      runId: caseData.runId,
      now: NOW,
    });
    commitFile(worktree.path, "own.txt", "own");
    const merged = await mergeRunWorktree(caseData.db, {
      root,
      planId: caseData.planId,
      runId: caseData.runId,
      now: NOW,
    });
    expect(merged.merged).toBe(false);
    if (!merged.merged) expect(merged.kind).toBe("acceptance");
    expect(git(root, ["rev-parse", "HEAD"])).toBe(before.head);
    expect(git(root, ["rev-parse", "HEAD^{tree}"])).toBe(before.tree);
    expect(git(root, ["status", "--porcelain"])).toBe(before.status);
    expect(git(root, ["rev-parse", `refs/heads/conductor/${caseData.planId}`])).toBe(before.plan);
    caseData.db.query("UPDATE runs SET status = 'failed' WHERE id = ?").run(caseData.runId);
    expect(deleteRunWorktree(caseData.db, { root, runId: caseData.runId, now: NOW, force: true })).toBe(true);
    expect(git(root, ["rev-parse", `refs/heads/conductor/${caseData.planId}`])).toBe(before.plan);
  }, 60_000);

  test("a fast-forward keeps the tested tree and does not re-run acceptance", async () => {
    const root = repo();
    const base = git(root, ["rev-parse", "HEAD"]);
    const caseData = seedCase(root, [{ kind: "command", command: "sh -c 'echo ran > .acceptance-ran'" }]);
    git(root, ["branch", `conductor/${caseData.planId}`, base]);
    const worktree = createRunWorktree(caseData.db, {
      root,
      planId: caseData.planId,
      runId: caseData.runId,
      now: NOW,
    });
    commitFile(worktree.path, "own.txt", "own");
    const merged = await mergeRunWorktree(caseData.db, {
      root,
      planId: caseData.planId,
      runId: caseData.runId,
      now: NOW,
      verifyAcceptance: false,
    });
    expect(merged.merged).toBe(true);
    if (merged.merged) expect(merged.kind).toBe("fast_forward");
    expect(existsSync(join(worktree.path, ".acceptance-ran"))).toBe(false);
    const planHead = git(root, ["rev-parse", `refs/heads/conductor/${caseData.planId}`]);
    const recorded = checkedRow(
      z.object({ result_commit: z.string().nullable() }),
      caseData.db.query("SELECT result_commit FROM runs WHERE id = ?").get(caseData.runId),
    )?.result_commit;
    expect(recorded).not.toBeNull();
    expect(planHead === recorded).toBe(true);
  }, 60_000);

  test("a rebase that changes the verdict fails and leaves the plan ref where it was", async () => {
    const root = repo();
    const base = git(root, ["rev-parse", "HEAD"]);
    // The criterion is true before the rebase and false after the plan-side
    // file arrives with the rebase.
    const caseData = seedCase(root, [{ kind: "command", command: "sh -c 'test ! -f plan-side.txt'" }]);
    git(root, ["branch", `conductor/${caseData.planId}`, base]);
    const worktree = createRunWorktree(caseData.db, {
      root,
      planId: caseData.planId,
      runId: caseData.runId,
      now: NOW,
    });
    commitFile(worktree.path, "own.txt", "own");
    const beforeCriterion = Bun.spawnSync(["sh", "-c", "test ! -f plan-side.txt"], { cwd: worktree.path });
    expect(beforeCriterion.exitCode).toBe(0);
    const rootBefore = {
      head: git(root, ["rev-parse", "HEAD"]),
      tree: git(root, ["rev-parse", "HEAD^{tree}"]),
      status: git(root, ["status", "--porcelain"]),
    };
    const planSide = advancePlanBranch(root, caseData.planId, "plan-side.txt", "plan moved\n");
    expect(git(root, ["rev-parse", `refs/heads/conductor/${caseData.planId}`])).toBe(planSide);
    const merged = await mergeRunWorktree(caseData.db, {
      root,
      planId: caseData.planId,
      runId: caseData.runId,
      now: NOW,
      verifyAcceptance: false,
    });
    expect(merged.merged).toBe(false);
    if (!merged.merged) expect(merged.kind).toBe("acceptance");
    expect(git(root, ["rev-parse", `refs/heads/conductor/${caseData.planId}`])).toBe(planSide);
    expect(git(root, ["rev-parse", "HEAD"])).toBe(rootBefore.head);
    expect(git(root, ["rev-parse", "HEAD^{tree}"])).toBe(rootBefore.tree);
    expect(git(root, ["status", "--porcelain"])).toBe(rootBefore.status);
  }, 60_000);

  test("a rebase changes the tree, so acceptance runs again before the ref moves", async () => {
    const root = repo();
    const base = git(root, ["rev-parse", "HEAD"]);
    const caseData = seedCase(root, [{ kind: "command", command: "sh -c 'echo ran > .acceptance-ran'" }]);
    git(root, ["branch", `conductor/${caseData.planId}`, base]);
    const worktree = createRunWorktree(caseData.db, {
      root,
      planId: caseData.planId,
      runId: caseData.runId,
      now: NOW,
    });
    commitFile(worktree.path, "own.txt", "own");
    advancePlanBranch(root, caseData.planId, "other.txt", "plan moved");
    const merged = await mergeRunWorktree(caseData.db, {
      root,
      planId: caseData.planId,
      runId: caseData.runId,
      now: NOW,
      verifyAcceptance: false,
    });
    expect(merged.merged).toBe(true);
    if (merged.merged) expect(merged.kind).toBe("rebase");
    expect(existsSync(join(worktree.path, ".acceptance-ran"))).toBe(true);
  }, 60_000);
});
