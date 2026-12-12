import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";
import { isInside, worktreesDir } from "#src/shared/state-dir.ts";

const NOW = 1_700_000_000_000;

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-wiring-"));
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
  const clock = new FixedClock(NOW);
  runtime.addSession("rt-1", "ws");
  const config = {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, isolateWorktrees: true },
  };
  const conductor = new Conductor({ db, clock, runtime, config, ownerId: "daemon", workspaceRoot: root });
  const workspace = conductor.registerWorkspace({ name: "w", rootPath: root });
  if (!workspace) throw new Error("workspace was not registered");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "worktree",
    goal: "isolate",
    steps: [{ key: "s1", title: "one", description: "write", acceptance: [] }],
  });
  return { db, conductor, plan, session };
}

async function dispatchOne(conductor: Conductor, planId: string): Promise<string> {
  conductor.submitPlan(planId);
  await conductor.tick();
  const step = getPlanSteps(conductor.db, planId)[0];
  if (!step) throw new Error("missing step");
  return step.id;
}

describe("worktree wiring", () => {
  test("dispatch creates a worktree and the run works there", async () => {
    const root = repo();
    const fake = new FakeRuntime();
    const { db, conductor, plan } = setup(root, fake);
    const stepId = await dispatchOne(conductor, plan.id);

    const run = getLatestRunForStep(db, stepId);
    expect(isInside(worktreesDir(root), run?.worktree_path ?? "")).toBe(true);
    expect(existsSync(join(root, ".conductor"))).toBe(false);
    expect(run?.worktree_path ? existsSync(run.worktree_path) : false).toBe(true);
    expect(run?.base_commit).toBe(git(root, ["rev-parse", "master"]));
  });

  test("a runtime without worktrees waits with a named gate", async () => {
    const root = repo();
    const { db, conductor, plan } = setup(root, new NoWorktreeRuntime());
    const stepId = await dispatchOne(conductor, plan.id);

    const step = checkedRow(
      z.object({ status: z.string(), dispatch_blocked_json: z.string().nullable() }),
      db.query("SELECT status, dispatch_blocked_json FROM steps WHERE id = ?").get(stepId),
    );
    expect(step?.status).toBe("ready");
    expect(step?.dispatch_blocked_json).toContain("worktree_unsupported");
  });

  test("verification merges the run worktree and records the merged commit", async () => {
    const root = repo();
    const fake = new FakeRuntime();
    const { db, conductor, plan } = setup(root, fake);
    const stepId = await dispatchOne(conductor, plan.id);
    const run = getLatestRunForStep(db, stepId);
    if (!run?.worktree_path) throw new Error("no worktree");

    writeFileSync(join(run.worktree_path, "added.txt"), "added\n");
    git(run.worktree_path, ["add", "."]);
    git(run.worktree_path, ["commit", "-q", "-m", "work"]);
    db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(run.id);
    db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(stepId);
    const verifying = checkedRow(idRowSchema, db.query("SELECT id FROM steps WHERE id = ?").get(stepId));
    if (!verifying) throw new Error("missing step");
    const step = getPlanSteps(db, plan.id)[0];
    if (!step) throw new Error("missing step");
    expect(await conductor.verifyStep(step)).toBe(true);

    const merged = getLatestRunForStep(db, stepId);
    expect(merged?.result_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(root, ["show", `conductor/${plan.id}:added.txt`])).toBe("added");
    expect(getPlanSteps(db, plan.id)[0]?.status).toBe("done");
  });
});
