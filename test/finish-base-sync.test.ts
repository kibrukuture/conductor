import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import {
  type FinishPullRequestPort,
  type FinishRepo,
  finishPlan,
  GitHubPullRequestPort,
  GitPlanRepo,
} from "#src/capabilities/truth/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;
const PLAN = "pl-base-sync";
const STEP = {
  key: "one",
  title: "one",
  description: "do the work",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function git(root: string, args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function commit(root: string, message: string): string {
  git(root, [
    "-c",
    "user.email=test@conductor.local",
    "-c",
    "user.name=Conductor",
    "commit",
    "--allow-empty",
    "-m",
    message,
  ]);
  return git(root, ["rev-parse", "HEAD"]);
}

function repoWithOrigin(ctx: TestCtx): { origin: string; first: string; second: string } {
  const origin = mkdtempSync(join(tmpdir(), "conductor-origin-"));
  git(origin, ["init", "--bare"]);
  git(ctx.root, ["init", "-b", "master"]);
  const first = commit(ctx.root, "first");
  git(ctx.root, ["remote", "add", "origin", origin]);
  git(ctx.root, ["push", "-u", "origin", "master"]);
  const second = commit(ctx.root, "second");
  git(ctx.root, ["push", "origin", "master"]);
  git(ctx.root, ["fetch", "origin"]);
  git(ctx.root, ["reset", "--hard", first]);
  return { origin, first, second };
}

function finishFixture(): { db: ReturnType<typeof openDatabase>; planId: string } {
  const db = openDatabase(":memory:");
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws','/tmp',?,?)").run(
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit, final_check_status, created_at, updated_at)
     VALUES (?, 'se', 1, 'finish', 'goal', 'active', 'conductor/x', 'base-sha', 'passed', ?, ?)`,
  ).run(PLAN, NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-one', ?, 1, 'one', 'one', 'd', '[]', '[]', 'done', ?, ?)`,
  ).run(PLAN, NOW, NOW);
  ensurePlanFinish(db, PLAN, NOW);
  return { db, planId: PLAN };
}

describe("the finish keeps the local base current", () => {
  test("the finish fast-forwards the local base after the merge", async () => {
    const ctx = makeCtx({ attach: true });
    const repos = repoWithOrigin(ctx);
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "base sync",
      goal: "branch from origin",
      steps: [STEP],
    });
    const base = mustExist(plan.base_commit, "base");
    const head = git(ctx.root, ["rev-parse", "--short", "HEAD"]);
    expect(base).not.toBe(head);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    ctx.db.query("UPDATE plans SET status = 'active', final_check_status = 'passed' WHERE id = ?").run(plan.id);
    git(ctx.root, ["checkout", mustExist(plan.branch, "branch")]);
    commit(ctx.root, "plan work");

    const finished = await finishPlan({
      db: ctx.db,
      planId: plan.id,
      now: NOW,
      isProven: () => true,
      port: {
        openOrFind: (input) => Promise.resolve({ number: 7, headSha: input.headSha, url: "https://example/7" }),
        gateState: () => Promise.resolve("success"),
        merge: () => Promise.resolve(repos.second),
        deleteBranch: () => Promise.resolve(),
      },
      repo: new GitPlanRepo(ctx.root),
    });
    expect(finished.merged).toBe(true);
    expect(git(ctx.root, ["rev-parse", "master"])).toBe(base);
  });

  test("the finish calls syncBase on the repo it is given", async () => {
    const setup = finishFixture();
    const calls: { synced: number; base: string | null } = { synced: 0, base: null };
    const port: FinishPullRequestPort = {
      openOrFind: (input) => Promise.resolve({ number: 7, headSha: input.headSha, url: "https://example/7" }),
      gateState: () => Promise.resolve("success"),
      merge: () => Promise.resolve("merge-sha"),
      deleteBranch: () => Promise.resolve(),
    };
    const repo: FinishRepo = {
      fetch: () => undefined,
      syncBase: (base) => {
        calls.synced += 1;
        calls.base = base;
      },
      pushBranch: () => undefined,
      branchHead: () => "head-sha",
      isAncestor: () => true,
      deleteLocal: () => undefined,
    };
    const outcome = await finishPlan({
      db: setup.db,
      planId: setup.planId,
      now: NOW,
      port,
      repo,
      isProven: () => true,
    });
    expect(outcome.merged).toBe(true);
    expect(calls).toEqual({ synced: 1, base: "master" });
  });

  test("a plan branches from origin/master, not a stale local master", () => {
    const ctx = makeCtx({ attach: true });
    const repos = repoWithOrigin(ctx);
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "origin base",
      goal: "use the fetched base",
      steps: [STEP],
    });
    expect(plan.base_commit).toBe(repos.second);
    expect(git(ctx.root, ["rev-parse", "master"])).toBe(repos.first);
    expect(git(ctx.root, ["rev-parse", `conductor/${plan.id}`])).toBe(repos.second);
  });
});

describe("the finish branch delete", () => {
  test("deleting an absent branch is a no-op", async () => {
    const ctx = makeCtx({ attach: true });
    repoWithOrigin(ctx);
    const repo = new GitPlanRepo(ctx.root);
    expect(() => repo.deleteLocal("conductor/absent", "master")).not.toThrow();
    const port = new GitHubPullRequestPort(ctx.root);
    await port.deleteBranch("conductor/absent");
  });

  test("a present branch is deleted on both sides", async () => {
    const ctx = makeCtx({ attach: true });
    repoWithOrigin(ctx);
    git(ctx.root, ["branch", "conductor/present"]);
    git(ctx.root, ["push", "origin", "conductor/present"]);
    const repo = new GitPlanRepo(ctx.root);
    repo.deleteLocal("conductor/present", "master");
    expect(() => git(ctx.root, ["rev-parse", "--verify", "conductor/present"])).toThrow();
    const port = new GitHubPullRequestPort(ctx.root);
    await port.deleteBranch("conductor/present");
    expect(git(ctx.root, ["ls-remote", "--heads", "origin", "conductor/present"])).toBe("");
  });
});
