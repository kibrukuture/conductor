import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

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
  test("a runtime without worktrees waits with a named reason and never falls back", async () => {
    const root = repo();
    const fake = new NoWorktreeRuntime();
    const { db, conductor, session } = setup(root, fake);
    const planId = dispatchPlan(conductor, session.id, "no-wt");
    await conductor.tick();
    const step = getPlanSteps(db, planId)[0];
    if (!step) throw new Error("missing step");
    const blockedStep = checkedRow(
      z.object({ status: z.string(), blocked: z.string().nullable() }),
      db.query("SELECT status, dispatch_blocked_json AS blocked FROM steps WHERE id = ?").get(step.id),
    );
    expect(blockedStep?.status).toBe("ready");
    expect(blockedStep?.blocked).toContain("worktree_unsupported");
    const rootRuns = checkedRow(
      z.object({ count: z.number() }),
      db.query("SELECT COUNT(*) AS count FROM runs WHERE worktree_path = ?").get(root),
    );
    expect(rootRuns?.count).toBe(0);
  }, 120_000);
});
