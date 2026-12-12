import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { requeueStaleSteps } from "#src/capabilities/truth/application/reconcile-stale.ts";
import { reconcileTruth } from "#src/capabilities/truth/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function git(cwd: string, args: readonly string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${outcome.stderr.toString()}`);
  return outcome.stdout.toString().trim();
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "conductor-replay-"));
  git(dir, ["init", "-q"]);
  git(dir, ["checkout", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "conductor@local"]);
  git(dir, ["config", "user.name", "Conductor"]);
  writeFileSync(join(dir, "base.txt"), "base");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "base"]);
  return dir;
}

function commitFile(root: string, path: string, text: string): { sha: string; tree: string } {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  git(root, ["add", path]);
  git(root, ["commit", "-q", "-m", `add ${path}`]);
  return { sha: git(root, ["rev-parse", "HEAD"]), tree: git(root, ["rev-parse", "HEAD^{tree}"]) };
}

/** A commit with the same tree but a new sha, as a content-preserving replay. */
function replaySameTree(root: string, tree: string, parent: string, message: string): string {
  return git(root, ["commit-tree", tree, "-p", parent, "-m", message]);
}

interface Seed {
  readonly db: Database;
  readonly stepId: string;
}

function seed(root: string): Seed {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws1','ws',?,'{}',?,?)",
  ).run(root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES ('se1','ws1','opencode','rt','auto',?,?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES ('pl1','se1',1,'t','g','active',?,?)",
  ).run(NOW, NOW);
  ensurePlanFinish(db, "pl1", NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st1','pl1',1,'k','k','d','[]','[]','done',?,?)`,
  ).run(NOW, NOW);
  return { db, stepId: "st1" };
}

function bind(target: Seed, sha: string, tree: string): void {
  target.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, result_tree, changed_paths_json, no_code_change, created_at, updated_at)
       VALUES ('rn1', ?, 'se1', 1, 'succeeded', ?, ?, '[]', 0, ?, ?)`,
    )
    .run(target.stepId, sha, tree, NOW, NOW);
}

function status(target: Seed): string {
  return mustExist(
    checkedRow(
      z.object({ status: z.string() }),
      target.db.query("SELECT status FROM steps WHERE id = ?").get(target.stepId),
    ),
    "step",
  ).status;
}

describe("a done step's identity across a replay", () => {
  test("a content-preserving replay keeps the verdict", async () => {
    const root = repo();
    const base = git(root, ["rev-parse", "HEAD"]);
    const target = seed(root);
    const original = commitFile(root, "src/a.ts", "a");
    bind(target, original.sha, original.tree);
    const replayed = replaySameTree(root, original.tree, base, "replayed");
    git(root, ["reset", "--hard", replayed]);
    const ancestor = Bun.spawnSync(["git", "-C", root, "merge-base", "--is-ancestor", original.sha, "HEAD"]);
    expect(ancestor.exitCode).toBe(1);
    const report = await reconcileTruth(target.db, { now: NOW });
    expect(report.staleSteps).toBe(0);
    expect(status(target)).toBe("done");
  });

  test("a content-changing replay marks the step stale, then requeues it for repair", async () => {
    const root = repo();
    const base = git(root, ["rev-parse", "HEAD"]);
    const target = seed(root);
    const original = commitFile(root, "src/a.ts", "a");
    bind(target, original.sha, original.tree);
    const changed = commitFile(root, "src/b.ts", "b");
    const replayed = replaySameTree(root, changed.tree, base, "content changed");
    git(root, ["reset", "--hard", replayed]);
    const report = await reconcileTruth(target.db, { now: NOW });
    expect(report.staleSteps).toBe(1);
    expect(status(target)).toBe("stale");
    expect(requeueStaleSteps(target.db, NOW + 1)).toBe(1);
    expect(status(target)).toBe("repairing");
    const reason = mustExist(
      checkedRow(
        z.object({ stale_reason: z.string().nullable() }),
        target.db.query("SELECT stale_reason FROM steps WHERE id = ?").get(target.stepId),
      ),
      "step",
    );
    expect(reason.stale_reason).toBe("commit_unreachable");
  });

  test("a reachable commit whose tree changed is stale even without a replay", async () => {
    const root = repo();
    const target = seed(root);
    const original = commitFile(root, "src/a.ts", "a");
    bind(target, original.sha, "0".repeat(40));
    const report = await reconcileTruth(target.db, { now: NOW });
    expect(report.staleSteps).toBe(1);
    expect(status(target)).toBe("stale");
  });
});
