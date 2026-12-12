import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { landPlan } from "#src/capabilities/truth/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { MIGRATIONS, openDatabase } from "#src/shared/db.ts";
import { checkedJson, checkedRows } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function git(cwd: string, args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  }
  return run.stdout.toString().trim();
}

function write(root: string, path: string, text: string): void {
  writeFileSync(join(root, path), text);
}

interface Fixture {
  readonly root: string;
  readonly bare: string;
  readonly db: Database;
  readonly base: string;
  readonly branch: string;
  readonly planId: string;
}

interface FixtureOptions {
  readonly planStatus?: string;
  readonly stepStatuses?: readonly string[];
  readonly oldSchema?: boolean;
}

function seed(fixture: Fixture): void {
  const db = fixture.db;
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws1', 'ws', ?, '{}', ?, ?)",
  ).run(fixture.root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES ('se1', 'ws1', 'opencode', 'rt1', 'auto', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES (?, 'se1', 1, 'land', 'goal', 'done', ?, ?)",
  ).run(fixture.planId, NOW, NOW);
}

function addStep(db: Database, planId: string, key: string, status: string): void {
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES (?, ?, 1, ?, ?, 'd', '[]', '[]', ?, ?, ?)`,
  ).run(`st-${key}`, planId, key, key, status, NOW, NOW);
}

function fixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "conductor-land-"));
  const bare = mkdtempSync(join(tmpdir(), "conductor-land-remote-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  write(root, "base.txt", "base");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  git(bare, ["init", "--bare", "-q"]);
  git(root, ["remote", "add", "origin", bare]);
  git(root, ["push", "-q", "-u", "origin", "master"]);
  git(root, ["checkout", "-q", "-b", "conductor/pl-land"]);
  write(root, "feature.txt", "one");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "feature one"]);
  write(root, "feature2.txt", "two");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "feature two"]);

  const db = openDatabase(
    ":memory:",
    options.oldSchema ? { migrations: MIGRATIONS.filter((migration) => migration.version <= 18) } : {},
  );
  const planId = "pl-land";
  const result: Fixture = { root, bare, db, base, branch: "conductor/pl-land", planId };
  seed(result);
  db.query("UPDATE plans SET status = ? WHERE id = ?").run(options.planStatus ?? "done", planId);
  const statuses = options.stepStatuses ?? ["done", "done"];
  statuses.forEach((status, index) => {
    addStep(db, planId, `step-${index + 1}`, status);
  });
  return result;
}

function request(f: Fixture, overrides: Record<string, unknown> = {}) {
  return {
    root: f.root,
    planId: f.planId,
    branch: f.branch,
    target: "master",
    remote: "origin",
    gateCommand: "true",
    now: NOW,
    db: f.db,
    ...overrides,
  };
}

function remoteHead(f: Fixture, branch = "master"): string {
  return git(f.bare, ["rev-parse", `refs/heads/${branch}`]);
}

describe("land policy", () => {
  test("lands a complete plan by rebasing and fast-forwarding master", async () => {
    const f = fixture();
    const branchHead = git(f.root, ["rev-parse", "conductor/pl-land"]);
    const outcome = await landPlan(request(f));
    expect(outcome.landed).toBe(true);
    if (!outcome.landed) return;
    expect(outcome.previous).toBe(f.base);
    expect(outcome.target).toBe("master");
    expect(remoteHead(f)).toBe(outcome.commit);
    expect(git(f.root, ["rev-parse", "master"])).toBe(outcome.commit);
    expect(git(f.bare, ["log", "-1", "--format=%s", "master"])).toBe("feature two");
    expect(git(f.root, ["rev-parse", "conductor/pl-land"])).toBe(branchHead);

    const events = checkedRows(
      z.object({ event: z.string(), payload_json: z.string(), commit_sha: z.string() }),
      f.db.query("SELECT event, payload_json, commit_sha FROM truth_events WHERE event = 'plan.landed'").all(),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.commit_sha).toBe(outcome.commit);
    const payload = checkedJson(
      z.object({ planId: z.string().optional(), target: z.string().optional() }),
      events[0]?.payload_json ?? "{}",
      {},
    );
    expect(payload.planId).toBe(f.planId);
    expect(payload.target).toBe("master");
  });

  test("refuses to land when the database schema is behind", async () => {
    const f = fixture({ oldSchema: true });
    const before = remoteHead(f);
    const outcome = await landPlan(request(f));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("schema");
    expect(remoteHead(f)).toBe(before);
  });

  test("refuses a plan that is not done", async () => {
    const f = fixture({ planStatus: "active" });
    const before = remoteHead(f);
    const outcome = await landPlan(request(f));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("plan_not_done");
    expect(remoteHead(f)).toBe(before);
  });

  test("refuses a plan with unfinished steps", async () => {
    const f = fixture({ stepStatuses: ["done", "ready"] });
    const outcome = await landPlan(request(f));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("incomplete");
    expect(outcome.landed ? "" : outcome.reason).toContain("step-2:ready");
  });

  test("refuses force and delete", async () => {
    const f = fixture();
    expect((await landPlan(request(f, { force: true }))).landed).toBe(false);
    expect((await landPlan(request(f, { delete: true }))).landed).toBe(false);
  });

  test("refuses a recorded base that is not an ancestor of the target", async () => {
    const f = fixture();
    git(f.root, ["checkout", "-q", "-b", "side"]);
    write(f.root, "side.txt", "side");
    git(f.root, ["add", "."]);
    git(f.root, ["commit", "-q", "-m", "side"]);
    const side = git(f.root, ["rev-parse", "HEAD"]);
    git(f.root, ["checkout", "-q", "conductor/pl-land"]);
    const outcome = await landPlan(request(f, { baseCommit: side }));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("base_not_ancestor");
  });

  test("refuses when the target branch is checked out", async () => {
    const f = fixture();
    const scratch = mkdtempSync(join(tmpdir(), "conductor-land-checkout-"));
    git(f.root, ["worktree", "add", "-q", scratch, "master"]);
    const outcome = await landPlan(request(f));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("target_checked_out");
    git(f.root, ["worktree", "remove", "--force", scratch]);
  });

  test("a conflicting rebase leaves the remote and the branch untouched", async () => {
    const f = fixture();
    git(f.root, ["checkout", "-q", "master"]);
    write(f.root, "feature.txt", "master wins");
    git(f.root, ["add", "."]);
    git(f.root, ["commit", "-q", "-m", "master change"]);
    git(f.root, ["push", "-q", "origin", "master"]);
    const master = git(f.root, ["rev-parse", "master"]);
    git(f.root, ["checkout", "-q", "conductor/pl-land"]);
    const branchHead = git(f.root, ["rev-parse", "HEAD"]);

    const outcome = await landPlan(request(f));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("conflict");
    expect(remoteHead(f)).toBe(master);
    expect(git(f.root, ["rev-parse", "conductor/pl-land"])).toBe(branchHead);
  });

  test("a failed gate leaves the remote untouched", async () => {
    const f = fixture();
    const before = remoteHead(f);
    const outcome = await landPlan(request(f, { gateCommand: "false" }));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("gate_failed");
    expect(remoteHead(f)).toBe(before);
    expect(git(f.root, ["rev-parse", "master"])).toBe(f.base);
  });

  test("a master that moves during the gate is refused", async () => {
    const f = fixture();
    const other = mkdtempSync(join(tmpdir(), "conductor-land-other-"));
    git(other, ["clone", "-q", f.bare, "."]);
    git(other, ["config", "user.email", "other@local"]);
    git(other, ["config", "user.name", "Other"]);
    write(other, "other.txt", "other");
    git(other, ["add", "."]);
    git(other, ["commit", "-q", "-m", "other landing"]);

    // The gate waits in its worktree until the other landing has been pushed.
    const landing = landPlan(request(f, { gateCommand: "until [ -f pushed ]; do sleep 0.05; done" }));
    git(other, ["push", "-q", "origin", "master"]);
    const gatePaths = git(f.root, ["worktree", "list", "--porcelain"]).matchAll(/^worktree (.+)$/gm);
    writeFileSync(join(mustExist([...gatePaths].at(-1)?.[1], "the gate's worktree"), "pushed"), "");
    const outcome = await landing;
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("moved");
    expect(git(f.root, ["rev-parse", "master"])).toBe(f.base);
  });

  test("refuses a branch that does not carry the plan id", async () => {
    const f = fixture();
    git(f.root, ["branch", "conductor/other", f.branch]);
    const outcome = await landPlan(request(f, { branch: "conductor/other" }));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("foreign_branch");
  });

  test("a missing remote is a named failure", async () => {
    const f = fixture();
    const outcome = await landPlan(request(f, { remote: "absent" }));
    expect(outcome.landed).toBe(false);
    expect(outcome.landed ? "" : outcome.kind).toBe("remote");
  });
});
