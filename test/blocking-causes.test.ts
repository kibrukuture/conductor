import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getLatestRunForStep, RUNTIME_FAILURE_LIMIT, RUNTIME_PAUSE_WAIT_MS } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import type { PromptOptions, RunHandle } from "#src/runtime/runtime/types.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { RuntimeUnavailableError } from "#src/runtime/runtime-failure.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedJson, checkedRow, countRowSchema } from "#src/shared/schema.ts";

// Each test reproduces one way a plan used to block though the work was fine.

const NOW = 1_700_000_000_000;

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function repo(options: { ignoreEngine?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-blocking-"));
  git(root, ["init", "-q"]);
  git(root, ["checkout", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  if (options.ignoreEngine !== false) writeFileSync(join(root, ".gitignore"), ".conductor/\n");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

function setup(root: string, runtime: FakeRuntime, autoCommit: "off" | "onStep" = "onStep") {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  runtime.addSession("rt-1", "ws");
  const config = {
    ...DEFAULT_CONFIG,
    policy: { ...DEFAULT_CONFIG.policy, isolateWorktrees: true },
    git: { ...DEFAULT_CONFIG.git, autoCommit },
  };
  const conductor = new Conductor({ db, clock, runtime, config, ownerId: "daemon", workspaceRoot: root });
  const workspace = conductor.registerWorkspace({ name: "w", rootPath: root });
  if (!workspace) throw new Error("workspace was not registered");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "blocking",
    goal: "never block on a fine run",
    steps: [{ key: "s1", title: "one", description: "write", acceptance: [] }],
  });
  conductor.submitPlan(plan.id);
  return { db, clock, conductor, plan };
}

type Setup = ReturnType<typeof setup>;

function stepOf(state: Setup) {
  const step = getPlanSteps(state.db, state.plan.id)[0];
  if (!step) throw new Error("missing step");
  return step;
}

/** Dispatches the step and returns its run worktree, the run left succeeded. */
async function succeededRun(state: Setup): Promise<string> {
  await state.conductor.tick();
  const run = getLatestRunForStep(state.db, stepOf(state).id);
  if (!run?.worktree_path) throw new Error("no worktree");
  state.db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(run.id);
  state.db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(stepOf(state).id);
  return run.worktree_path;
}

function repairKind(state: Setup): string | null {
  const blocked = stepOf(state).dispatch_blocked_json;
  if (!blocked) return null;
  return (
    checkedJson(z.object({ digest: z.object({ kind: z.string().optional() }).optional() }), blocked, {}).digest?.kind ??
    null
  );
}

function auditCount(state: Setup, action: string): number {
  return (
    checkedRow(countRowSchema, state.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action))?.n ??
    0
  );
}

describe("uncommitted agent work", () => {
  test("is committed by Conductor and merged, so the step is done", async () => {
    const root = repo();
    const state = setup(root, new FakeRuntime());
    const worktree = await succeededRun(state);
    writeFileSync(join(worktree, "added.txt"), "added\n");
    // Staged and unstaged at once, as the LP-1 agent left it.
    writeFileSync(join(worktree, "base.txt"), "changed\n");
    git(worktree, ["add", "base.txt"]);

    expect(await state.conductor.verifyStep(stepOf(state))).toBe(true);
    expect(stepOf(state).status).toBe("done");
    expect(git(root, ["show", `conductor/${state.plan.id}:added.txt`])).toBe("added");
    expect(git(root, ["show", `conductor/${state.plan.id}:base.txt`])).toBe("changed");
    expect(auditCount(state, "step.auto_committed")).toBe(1);
  });

  test("a rename is committed as one change", async () => {
    const root = repo();
    const state = setup(root, new FakeRuntime());
    const worktree = await succeededRun(state);
    git(worktree, ["mv", "base.txt", "moved.txt"]);

    expect(await state.conductor.verifyStep(stepOf(state))).toBe(true);
    expect(git(root, ["show", `conductor/${state.plan.id}:moved.txt`])).toBe("base");
  });

  test("a secret refuses the commit with its own repair, never a merge conflict", async () => {
    const root = repo();
    const state = setup(root, new FakeRuntime());
    const worktree = await succeededRun(state);
    writeFileSync(join(worktree, "config.txt"), `key=AKIA${"Q".repeat(16)}\n`);

    expect(await state.conductor.verifyStep(stepOf(state))).toBe(false);
    expect(stepOf(state).status).toBe("repairing");
    expect(repairKind(state)).toBe("commit_refused");
  });

  test("with auto-commit off, a dirty worktree asks for a commit, not a conflict resolution", async () => {
    const root = repo();
    const state = setup(root, new FakeRuntime(), "off");
    const worktree = await succeededRun(state);
    writeFileSync(join(worktree, "added.txt"), "added\n");

    expect(await state.conductor.verifyStep(stepOf(state))).toBe(false);
    expect(repairKind(state)).toBe("binding_missing");
  });
});

describe("Conductor's own files", () => {
  test("do not make the worktree dirty in a repository that does not ignore them", async () => {
    const root = repo({ ignoreEngine: false });
    const state = setup(root, new FakeRuntime());
    const worktree = await succeededRun(state);
    writeFileSync(join(worktree, "added.txt"), "added\n");
    git(worktree, ["add", "added.txt"]);
    git(worktree, ["commit", "-q", "-m", "work"]);
    mkdirSync(join(worktree, ".conductor", "evidence"), { recursive: true });
    writeFileSync(join(worktree, ".conductor", "evidence", "manifest.json"), "{}\n");

    expect(await state.conductor.verifyStep(stepOf(state))).toBe(true);
    expect(stepOf(state).status).toBe("done");
  });
});

describe("a plan branch that is busy", () => {
  test("defers the merge with backoff instead of charging a repair", async () => {
    const root = repo();
    const state = setup(root, new FakeRuntime());
    const worktree = await succeededRun(state);
    writeFileSync(join(worktree, "added.txt"), "added\n");
    git(worktree, ["add", "added.txt"]);
    git(worktree, ["commit", "-q", "-m", "work"]);
    const branch = `conductor/${state.plan.id}`;
    if (!Bun.spawnSync(["git", "-C", root, "rev-parse", "--verify", branch]).success) git(root, ["branch", branch]);
    const elsewhere = join(mkdtempSync(join(tmpdir(), "conductor-elsewhere-")), "checkout");
    git(root, ["worktree", "add", "-q", elsewhere, branch]);
    const attempts = stepOf(state).attempt_count;

    expect(await state.conductor.verifyStep(stepOf(state))).toBe(false);
    expect(stepOf(state).status).toBe("verifying");
    expect(stepOf(state).verify_next_at).toBeGreaterThan(NOW);
    expect(stepOf(state).attempt_count).toBe(attempts);

    git(root, ["worktree", "remove", "--force", elsewhere]);
    expect(await state.conductor.verifyStep(stepOf(state))).toBe(true);
    expect(stepOf(state).status).toBe("done");
  });
});

class UnreachableRuntime extends FakeRuntime {
  sends = 0;

  override sendPrompt(_sessionId: string, _prompt: string, _options: PromptOptions): Promise<RunHandle> {
    this.sends += 1;
    return Promise.reject(new RuntimeUnavailableError("t3 thread send failed with exit 1", false));
  }
}

describe("a runtime that cannot carry the run", () => {
  test("at dispatch hands the attempt back and holds the step on the health gate", async () => {
    const runtime = new UnreachableRuntime();
    const state = setup(repo(), runtime);
    await state.conductor.tick();

    expect(runtime.sends).toBe(1);
    expect(stepOf(state).status).toBe("ready");
    expect(stepOf(state).attempt_count).toBe(0);
    expect(getLatestRunForStep(state.db, stepOf(state).id)?.status).toBe("cancelled");
    const session = checkedRow(
      z.object({ runtime: z.string() }),
      state.db.query("SELECT runtime FROM sessions LIMIT 1").get(),
    );
    expect(state.conductor.health.isUnhealthy(session?.runtime ?? "")).toBe(true);

    // The clock has not passed the backoff: no retry, no charge.
    await state.conductor.tick();
    expect(runtime.sends).toBe(1);
    expect(stepOf(state).attempt_count).toBe(0);
  });

  test("while polling (thread unavailable) hands the attempt back", async () => {
    const runtime = new FakeRuntime();
    runtime.scriptSession("rt-1", [
      {
        outcome: "fail",
        payload: { error: "thread unavailable: t3 thread show failed with exit 1", runtimeFailure: "unavailable" },
      },
    ]);
    const state = setup(repo(), runtime);
    await state.conductor.tick();
    expect(stepOf(state).attempt_count).toBe(1);
    await state.conductor.tick();

    expect(stepOf(state).status).toBe("ready");
    expect(stepOf(state).attempt_count).toBe(0);
    expect(auditCount(state, "run.runtime_failed")).toBe(1);
  });

  test("that keeps failing pauses the plan with the reason, and never blocks the step", async () => {
    const runtime = new UnreachableRuntime();
    const state = setup(repo(), runtime);
    const planStatus = () =>
      checkedRow(
        z.object({ status: z.string() }),
        state.db.query("SELECT status FROM plans WHERE id = ?").get(state.plan.id),
      )?.status;
    for (let index = 0; index < RUNTIME_FAILURE_LIMIT + 2 && planStatus() !== "paused"; index += 1) {
      await state.conductor.tick();
      state.clock.advance(60 * 60_000);
    }

    expect(runtime.sends).toBe(RUNTIME_FAILURE_LIMIT);
    expect(stepOf(state).status).toBe("ready");
    expect(stepOf(state).attempt_count).toBe(0);
    const plan = checkedRow(
      z.object({ status: z.string() }),
      state.db.query("SELECT status FROM plans WHERE id = ?").get(state.plan.id),
    );
    expect(plan?.status).toBe("paused");
    const reason = checkedRow(
      z.object({ after_json: z.string() }),
      state.db.query("SELECT after_json FROM audit_log WHERE action = 'plan.paused' ORDER BY at DESC LIMIT 1").get(),
    );
    expect(reason?.after_json).toContain(`${RUNTIME_FAILURE_LIMIT} times in a row`);

    // The pause waits on the runtime, not on a person: after the wait Conductor
    // resumes it itself, tries again, and pauses again while it still fails.
    state.clock.advance(RUNTIME_PAUSE_WAIT_MS);
    await state.conductor.tick();
    expect(auditCount(state, "plan.auto_resumed")).toBe(1);
    expect(runtime.sends).toBe(RUNTIME_FAILURE_LIMIT + 1);
    expect(planStatus()).toBe("paused");
    expect(stepOf(state).attempt_count).toBe(0);
  });

  test("a pause the owner made is never resumed by Conductor", async () => {
    const state = setup(repo(), new FakeRuntime());
    state.conductor.pausePlan(state.plan.id);
    state.clock.advance(RUNTIME_PAUSE_WAIT_MS * 10);
    await state.conductor.tick();
    expect(
      checkedRow(
        z.object({ status: z.string() }),
        state.db.query("SELECT status FROM plans WHERE id = ?").get(state.plan.id),
      )?.status,
    ).toBe("paused");
    expect(auditCount(state, "plan.auto_resumed")).toBe(0);
  });
});
