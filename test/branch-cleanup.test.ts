import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { cleanupBranch } from "#src/capabilities/plans/index.ts";
import { parseRecord } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function git(cwd: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function commitFile(root: string, name: string): string {
  writeFileSync(join(root, name), `${name}\n`);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", name]);
  return git(root, ["rev-parse", "HEAD"]);
}

interface Fixture {
  readonly root: string;
  readonly bare: string;
  readonly db: Database;
  readonly mergedHead: string;
  readonly unmergedHead: string;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "branch-cleanup-"));
  const bare = mkdtempSync(join(tmpdir(), "branch-cleanup-remote-"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  commitFile(root, "base.txt");
  git(bare, ["init", "--bare", "-q"]);
  git(root, ["remote", "add", "origin", bare]);
  git(root, ["push", "-q", "-u", "origin", "master"]);

  git(root, ["checkout", "-q", "-b", "conductor/merged"]);
  const mergedHead = commitFile(root, "merged.txt");
  git(root, ["push", "-q", "-u", "origin", "conductor/merged"]);
  git(root, ["checkout", "-q", "master"]);
  git(root, ["merge", "-q", "--no-ff", "conductor/merged", "-m", "merge merged"]);
  git(root, ["push", "-q", "origin", "master"]);

  git(root, ["checkout", "-q", "-b", "conductor/unmerged"]);
  const unmergedHead = commitFile(root, "unmerged.txt");
  git(root, ["push", "-q", "-u", "origin", "conductor/unmerged"]);
  git(root, ["checkout", "-q", "master"]);

  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws', 'ws', ?, '{}', ?, ?)",
  ).run(root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se', 'ws', 'opencode', 'rt', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit, created_at, updated_at)
     VALUES ('pl-clean', 'se', 1, 'clean', 'goal', 'done', 'conductor/merged', 'base', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-one', 'pl-clean', 1, 'one', 'one', 'd', '[]', '[]', 'done', ?, ?)`,
  ).run(NOW, NOW);
  return { root, bare, db, mergedHead, unmergedHead };
}

function request(setup: Fixture, branch: string, overrides: Record<string, unknown> = {}) {
  return { db: setup.db, root: setup.root, branch, planId: "pl-clean", now: NOW, ...overrides };
}

describe("branch cleanup", () => {
  test("a merged branch is tagged, audited, and deleted locally and remotely", () => {
    const setup = fixture();
    const outcome = cleanupBranch(request(setup, "conductor/merged", { tag: "conductor/pl-clean@merge" }));
    expect(outcome.deleted).toBe(true);
    if (!outcome.deleted) return;
    expect(outcome.headCommit).toBe(setup.mergedHead);
    expect(outcome.mergeCommit.length).toBeGreaterThan(0);

    expect(Bun.spawnSync(["git", "-C", setup.root, "rev-parse", "--verify", "conductor/merged"]).exitCode).not.toBe(0);
    expect(Bun.spawnSync(["git", "-C", setup.bare, "rev-parse", "--verify", "conductor/merged"]).exitCode).not.toBe(0);
    expect(
      Bun.spawnSync(["git", "-C", setup.root, "merge-base", "--is-ancestor", setup.mergedHead, "master"]).exitCode,
    ).toBe(0);
    expect(git(setup.root, ["rev-parse", "conductor/pl-clean@merge"])).toBe(outcome.mergeCommit);

    const row = checkedRow(
      z.object({ after_json: z.string() }),
      setup.db
        .query("SELECT after_json FROM audit_log WHERE action = 'branch.deleted' AND entity_id = 'conductor/merged'")
        .get(),
    );
    expect(row).not.toBeNull();
    const payload = parseRecord(row?.after_json ?? "{}");
    expect(payload["headCommit"]).toBe(setup.mergedHead);
    expect(payload["mergeCommit"]).toBe(outcome.mergeCommit);
  });

  test("an unmerged branch is kept with an audit reason", () => {
    const setup = fixture();
    const outcome = cleanupBranch(request(setup, "conductor/unmerged"));
    expect(outcome.deleted ? "" : outcome.kind).toBe("unmerged");
    expect(git(setup.root, ["rev-parse", "conductor/unmerged"])).toBe(setup.unmergedHead);
    const kept = setup.db
      .query("SELECT id FROM audit_log WHERE action = 'branch.kept' AND entity_id = 'conductor/unmerged'")
      .get();
    expect(kept).not.toBeNull();
  });

  test("a branch checked out in a worktree is refused", () => {
    const setup = fixture();
    const worktree = mkdtempSync(join(tmpdir(), "branch-cleanup-wt-"));
    git(setup.root, ["worktree", "add", "-q", worktree, "conductor/merged"]);
    const outcome = cleanupBranch(request(setup, "conductor/merged"));
    expect(outcome.deleted ? "" : outcome.kind).toBe("worktree");
    expect(git(setup.root, ["rev-parse", "conductor/merged"])).toBe(setup.mergedHead);
    git(setup.root, ["worktree", "remove", "--force", worktree]);
  });

  test("a branch with an active run is refused", () => {
    const setup = fixture();
    setup.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at)
         VALUES ('run-live', 'st-one', 'se', 1, 'running', ?, ?)`,
      )
      .run(NOW, NOW);
    const outcome = cleanupBranch(request(setup, "conductor/merged"));
    expect(outcome.deleted ? "" : outcome.kind).toBe("active_run");
    expect(git(setup.root, ["rev-parse", "conductor/merged"])).toBe(setup.mergedHead);
  });

  test("master and a missing branch are refused", () => {
    const setup = fixture();
    expect(cleanupBranch(request(setup, "master")).deleted ? "" : "base").toBe("base");
    expect(cleanupBranch(request(setup, "conductor/absent")).deleted ? "" : "missing").toBe("missing");
  });
});
