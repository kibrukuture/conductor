import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { CommitRequest, PushRequest } from "#src/capabilities/truth/index.ts";
import { commitStep, pushPlanBranch, shouldCommit, shouldPush, validateCommit } from "#src/capabilities/truth/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;
const HASH = "a".repeat(64);
const POLICY = DEFAULT_CONFIG.git;

function asRow<T>(input: unknown): T {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- SQLite rows are untyped at this boundary.
  return input as T;
}

function git(cwd: string, args: string[]): string {
  const outcome = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (outcome.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${outcome.stderr.toString()}`);
  }
  return outcome.stdout.toString().trim();
}

function write(root: string, path: string, content: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

interface Repo {
  readonly root: string;
  readonly base: string;
}

function repo(): Repo {
  const root = mkdtempSync(join(tmpdir(), "conductor-policy-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "tester@local"]);
  git(root, ["config", "user.name", "Tester"]);
  write(root, "base.txt", "base");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return { root, base: git(root, ["rev-parse", "HEAD"]) };
}

function request(root: string, paths: string[], overrides: Partial<CommitRequest> = {}): CommitRequest {
  return {
    root,
    planId: "01M98PLAN",
    stepId: "01M98STEP",
    stepKey: "policy-step",
    title: "policy step",
    attempt: 1,
    evidenceHash: HASH,
    acceptance: "bun test test/commit-push-policy.test.ts",
    changedPaths: paths,
    now: NOW,
    ...overrides,
  };
}

function seedStep(root: string): { db: ReturnType<typeof openDatabase>; stepId: string } {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws1','ws',?, '{}', ?, ?)",
  ).run(root, NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES ('se1','ws1','opencode','rt1','auto', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES ('pl1','se1',1,'p','g','active', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st1','pl1',1,'policy-step','policy','d','[]','[]','verifying', ?, ?)`,
  ).run(NOW, NOW);
  return { db, stepId: "st1" };
}

describe("commit policy", () => {
  test("commits exactly the step's paths with the machine message", () => {
    const target = repo();
    write(target.root, "src/a.ts", "a");
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed).toBe(true);
    if (!outcome.committed) return;
    expect(outcome.changedPaths).toEqual(["src/a.ts"]);
    const message = git(target.root, ["log", "-1", "--format=%B"]);
    expect(validateCommit(message, "01M98PLAN")).toEqual([]);
    expect(git(target.root, ["log", "-1", "--format=%an <%ae>"])).toBe("Conductor <conductor@local>");
    expect(git(target.root, ["rev-parse", "HEAD^{tree}"])).toBe(outcome.tree);
  });

  test("an unrelated dirty file refuses the commit", () => {
    const target = repo();
    write(target.root, "src/a.ts", "a");
    write(target.root, "notes.txt", "someone else's work");
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed ? "" : outcome.kind).toBe("dirty_unrelated");
    expect(git(target.root, ["rev-parse", "HEAD"])).toBe(target.base);
    expect(git(target.root, ["status", "--porcelain"])).toContain("notes.txt");
  });

  test("engine state under .conductor is never treated as owner dirt", () => {
    const target = repo();
    write(target.root, "src/a.ts", "a");
    write(target.root, ".conductor/evidence/manifest.json", "{}");
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed).toBe(true);
    if (outcome.committed) {
      expect(outcome.changedPaths).toEqual(["src/a.ts"]);
      expect(git(target.root, ["status", "--porcelain"])).toContain(".conductor/");
    }
  });

  test("a secret in a changed file refuses the commit", () => {
    const target = repo();
    write(target.root, "src/config.ts", `export const key = "${"AKIA"}${"IOSFODNN7EXAMPLE"}";\n`);
    const outcome = commitStep(request(target.root, ["src/config.ts"]));
    expect(outcome.committed ? "" : outcome.kind).toBe("secret");
    expect(outcome.committed ? "" : outcome.reason).toContain("aws-access-key");
    expect(git(target.root, ["rev-parse", "HEAD"])).toBe(target.base);
  });

  test("another staged change refuses the commit", () => {
    const target = repo();
    write(target.root, "src/a.ts", "a");
    write(target.root, "src/b.ts", "b");
    git(target.root, ["add", "src/b.ts"]);
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed ? "" : outcome.kind).toBe("dirty_unrelated");
    expect(outcome.committed ? "" : outcome.reason).toContain("already staged");
  });

  test("nothing changed is reported, not committed", () => {
    const target = repo();
    const outcome = commitStep(request(target.root, ["src/a.ts"]));
    expect(outcome.committed ? "" : outcome.kind).toBe("nothing");
  });

  test("a commit is written to the truth log when a database is supplied", () => {
    const target = repo();
    const seed = seedStep(target.root);
    write(target.root, "src/a.ts", "a");
    const outcome = commitStep(request(target.root, ["src/a.ts"], { db: seed.db, stepId: seed.stepId }));
    expect(outcome.committed).toBe(true);
    const events = asRow<{ event: string; commit_sha: string }[]>(
      seed.db.query("SELECT event, commit_sha FROM truth_events WHERE step_id = ?").all(seed.stepId),
    );
    expect(events.some((entry) => entry.event === "step.committed")).toBe(true);
    expect(events[0]?.commit_sha).toBe(outcome.committed ? outcome.commit : "");
  });
});

interface Remote {
  readonly bare: string;
}

function withRemote(target: Repo): Remote {
  const bare = mkdtempSync(join(tmpdir(), "conductor-remote-"));
  git(bare, ["init", "--bare", "-q"]);
  git(target.root, ["remote", "add", "origin", bare]);
  return { bare };
}

function pushRequest(root: string, branch: string, commit: string, overrides: Partial<PushRequest> = {}): PushRequest {
  return {
    root,
    branch,
    commit,
    policy: POLICY,
    fullSuitePassed: true,
    secretScanClean: true,
    now: NOW,
    ...overrides,
  };
}

function branchCommit(root: string, branch: string, path: string, content: string): string {
  git(root, ["checkout", "-q", "-B", branch, "main"]);
  write(root, path, content);
  git(root, ["add", "--", path]);
  git(root, ["commit", "-q", "-m", `edit ${path}`]);
  const sha = git(root, ["rev-parse", "HEAD"]);
  git(root, ["checkout", "-q", "main"]);
  return sha;
}

describe("push policy", () => {
  test("pushes a plan branch to the remote and records the ref", () => {
    const target = repo();
    const remote = withRemote(target);
    const sha = branchCommit(target.root, "conductor/pl1", "src/a.ts", "a");
    const db = openDatabase(":memory:");
    const outcome = pushPlanBranch(pushRequest(target.root, "conductor/pl1", sha, { db }));
    expect(outcome).toEqual({ pushed: true, remote: "origin", branch: "conductor/pl1", commit: sha });
    expect(git(remote.bare, ["rev-parse", "refs/heads/conductor/pl1"])).toBe(sha);
    const events = asRow<{ event: string; commit_sha: string }[]>(
      db.query("SELECT event, commit_sha FROM truth_events WHERE step_id IS NULL").all(),
    );
    expect(events.some((entry) => entry.event === "step.pushed" && entry.commit_sha === sha)).toBe(true);
  });

  test("refuses force, delete, a failed suite, a dirty secret scan and unapproved protected paths", () => {
    const target = repo();
    withRemote(target);
    const sha = branchCommit(target.root, "conductor/pl1", "src/a.ts", "a");
    expect(pushPlanBranch(pushRequest(target.root, "conductor/pl1", sha, { force: true }))).toMatchObject({
      pushed: false,
      kind: "force",
    });
    expect(pushPlanBranch(pushRequest(target.root, "conductor/pl1", sha, { delete: true }))).toMatchObject({
      pushed: false,
      kind: "delete",
    });
    expect(pushPlanBranch(pushRequest(target.root, "conductor/pl1", sha, { fullSuitePassed: false }))).toMatchObject({
      pushed: false,
      kind: "suite",
    });
    expect(pushPlanBranch(pushRequest(target.root, "conductor/pl1", sha, { secretScanClean: false }))).toMatchObject({
      pushed: false,
      kind: "secret",
    });
    expect(
      pushPlanBranch(pushRequest(target.root, "conductor/pl1", sha, { protectedPathsChanged: ["src/shared/db.ts"] })),
    ).toMatchObject({ pushed: false, kind: "protected_path" });
    expect(
      pushPlanBranch(
        pushRequest(target.root, "conductor/pl1", sha, {
          protectedPathsChanged: ["src/shared/db.ts"],
          protectedApproved: true,
        }),
      ).pushed,
    ).toBe(true);
  });

  test("protects main and master and requires the branch prefix", () => {
    const target = repo();
    withRemote(target);
    const sha = branchCommit(target.root, "conductor/pl1", "src/a.ts", "a");
    expect(pushPlanBranch(pushRequest(target.root, "main", sha))).toMatchObject({
      pushed: false,
      kind: "protected_branch",
    });
    expect(pushPlanBranch(pushRequest(target.root, "master", sha))).toMatchObject({
      pushed: false,
      kind: "protected_branch",
    });
    const other = branchCommit(target.root, "feature/thing", "src/b.ts", "b");
    expect(pushPlanBranch(pushRequest(target.root, "feature/thing", other))).toMatchObject({
      pushed: false,
      kind: "prefix",
    });
  });

  test("a non-fast-forward is refused and the remote keeps its commit", () => {
    const target = repo();
    const remote = withRemote(target);
    const first = branchCommit(target.root, "conductor/pl1", "src/a.ts", "a");
    expect(pushPlanBranch(pushRequest(target.root, "conductor/pl1", first)).pushed).toBe(true);
    // A divergent commit lands on the remote branch from another clone.
    const other = mkdtempSync(join(tmpdir(), "conductor-other-"));
    git(other, ["clone", "-q", remote.bare, "."]);
    git(other, ["config", "user.email", "tester@local"]);
    git(other, ["config", "user.name", "Tester"]);
    git(other, ["checkout", "-q", "conductor/pl1"]);
    write(other, "src/b.ts", "b");
    git(other, ["add", "."]);
    git(other, ["commit", "-q", "-m", "divergent"]);
    git(other, ["push", "-q", "origin", "conductor/pl1"]);
    const divergent = git(other, ["rev-parse", "HEAD"]);

    expect(pushPlanBranch(pushRequest(target.root, "conductor/pl1", first))).toMatchObject({
      pushed: false,
      kind: "not_fast_forward",
    });
    expect(git(remote.bare, ["rev-parse", "refs/heads/conductor/pl1"])).toBe(divergent);
  });

  test("an unreachable remote is a named failure", () => {
    const target = repo();
    const sha = branchCommit(target.root, "conductor/pl1", "src/a.ts", "a");
    expect(pushPlanBranch(pushRequest(target.root, "conductor/pl1", sha))).toMatchObject({
      pushed: false,
      kind: "failed",
    });
  });

  test("policy switches decide when commit and push run", () => {
    expect(shouldCommit(POLICY)).toBe(true);
    expect(shouldCommit({ ...POLICY, autoCommit: "off" })).toBe(false);
    expect(shouldPush({ ...POLICY, autoPush: "off" }, "step")).toBe(false);
    expect(shouldPush({ ...POLICY, autoPush: "off" }, "plan")).toBe(false);
    expect(shouldPush({ ...POLICY, autoPush: "onStep" }, "step")).toBe(true);
    expect(shouldPush({ ...POLICY, autoPush: "onStep" }, "plan")).toBe(false);
    expect(shouldPush({ ...POLICY, autoPush: "onPlan" }, "step")).toBe(false);
    expect(shouldPush({ ...POLICY, autoPush: "onPlan" }, "plan")).toBe(true);
  });
});
