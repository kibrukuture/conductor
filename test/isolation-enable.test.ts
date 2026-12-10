import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getLatestRunForStep, recordRunBinding } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, parseJson, row } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-iso-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, ".gitignore"), ".conductor/\n");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

class NoWorktreeRuntime extends FakeRuntime {
  override capabilities() {
    return { ...super.capabilities(), worktrees: false };
  }
}

function setup(root: string, runtime: FakeRuntime) {
  const db = openDatabase(":memory:");
  const config = {
    ...DEFAULT_CONFIG,
    policy: {
      ...DEFAULT_CONFIG.policy,
      isolateWorktrees: true,
      autoAcceptPlans: true,
      graphAdmission: true,
    },
  };
  const conductor = new Conductor({
    db,
    clock: new FixedClock(NOW),
    runtime,
    config,
    ownerId: "daemon",
    workspaceRoot: root,
  });
  const workspace = conductor.registerWorkspace({ name: "w", rootPath: root });
  if (!workspace) throw new Error("workspace was not registered");
  runtime.addSession("rt-1", "ws");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, conductor, session };
}

function dispatchPlan(conductor: Conductor, sessionId: string, key: string) {
  const plan = conductor.createPlan({
    sessionId,
    title: `plan ${key}`,
    goal: "isolation",
    steps: [{ key, title: key, description: "write", acceptance: [] }],
  });
  conductor.submitPlan(plan.id);
  return plan.id;
}

describe("per-run isolation", () => {
  test("two plans with dirty worktrees dispatch, bind and see only their own files", async () => {
    const root = repo();
    const fake = new FakeRuntime();
    const { db, conductor, session } = setup(root, fake);
    fake.addSession("rt-2", "ws");
    const sessionB = conductor.ensureSession({ workspaceId: session.workspace_id, runtimeSessionId: "rt-2" });
    conductor.attachSession(sessionB.id, "tester");
    const planA = dispatchPlan(conductor, session.id, "a");
    const planB = dispatchPlan(conductor, sessionB.id, "b");
    const stepA = getPlanSteps(db, planA)[0];
    const stepB = getPlanSteps(db, planB)[0];
    if (!stepA || !stepB) throw new Error("missing steps");
    expect(await conductor.startStep(stepA.id)).toBe(true);
    expect(await conductor.startStep(stepB.id)).toBe(true);
    const runA = getLatestRunForStep(db, stepA.id);
    const runB = getLatestRunForStep(db, stepB.id);
    if (!runA?.worktree_path || !runB?.worktree_path) throw new Error("no isolated worktree");
    expect(runA.worktree_path).not.toBe(runB.worktree_path);
    expect(runA.worktree_path).not.toBe(root);
    expect(runB.worktree_path).not.toBe(root);

    // Each agent commits its own file and leaves an untracked note in its tree.
    writeFileSync(join(runA.worktree_path, "only-a.txt"), "a");
    git(runA.worktree_path, ["add", "only-a.txt"]);
    git(runA.worktree_path, ["commit", "-q", "-m", "a"]);
    writeFileSync(join(runA.worktree_path, "note-a.txt"), "a");
    writeFileSync(join(runB.worktree_path, "only-b.txt"), "b");
    git(runB.worktree_path, ["add", "only-b.txt"]);
    git(runB.worktree_path, ["commit", "-q", "-m", "b"]);
    writeFileSync(join(runB.worktree_path, "note-b.txt"), "b");

    // The shared root carries a third plan's dirty tracked file, which must not
    // reach either binding.
    writeFileSync(join(root, "base.txt"), "another plan was here\n");

    const boundA = recordRunBinding(db, { runId: runA.id, root, now: NOW });
    const boundB = recordRunBinding(db, { runId: runB.id, root, now: NOW });
    expect(boundA.bound).toBe(true);
    expect(boundB.bound).toBe(true);

    const pathsA = row<{ paths: string }>(
      db.query("SELECT changed_paths_json AS paths FROM runs WHERE id = ?").get(runA.id),
    );
    const pathsB = row<{ paths: string }>(
      db.query("SELECT changed_paths_json AS paths FROM runs WHERE id = ?").get(runB.id),
    );
    const changedA = parseJson<string[]>(pathsA?.paths ?? "[]", []);
    const changedB = parseJson<string[]>(pathsB?.paths ?? "[]", []);
    expect(changedA).toEqual(["only-a.txt"]);
    expect(changedB).toEqual(["only-b.txt"]);
    expect(git(runA.worktree_path, ["status", "--porcelain"]).includes("only-b")).toBe(false);
    expect(git(runB.worktree_path, ["status", "--porcelain"]).includes("only-a")).toBe(false);
  }, 120_000);

  test("a runtime without worktrees blocks with a named reason and never falls back", async () => {
    const root = repo();
    const fake = new NoWorktreeRuntime();
    const { db, conductor, session } = setup(root, fake);
    const planId = dispatchPlan(conductor, session.id, "no-wt");
    await conductor.tick();
    const step = getPlanSteps(db, planId)[0];
    if (!step) throw new Error("missing step");
    const blockedStep = row<{ status: string; blocked: string | null }>(
      db.query("SELECT status, dispatch_blocked_json AS blocked FROM steps WHERE id = ?").get(step.id),
    );
    expect(blockedStep?.status).toBe("blocked");
    expect(blockedStep?.blocked).toContain("worktree_unsupported");
    const rootRuns = row<{ count: number }>(
      db.query("SELECT COUNT(*) AS count FROM runs WHERE worktree_path = ?").get(root),
    );
    expect(rootRuns?.count).toBe(0);
  }, 120_000);
});
