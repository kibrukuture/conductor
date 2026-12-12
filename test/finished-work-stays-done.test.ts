import { describe, expect, test } from "bun:test";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { CLEAN_SOURCE, commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

const RECHECK_MS = DEFAULT_CONFIG.tuning.truthReconcileMs + 1000;
const PACKAGE = JSON.stringify({ name: "x", scripts: { test: "bun test" } });

/**
 * A real repository and a plan of two steps. The fake agent commits `work[key]`
 * in its worktree; a step without an entry is left running.
 */
function setup(work: Record<string, Record<string, string>>, files: Record<string, string> = {}) {
  const root = fixtureRepo({ ".gitignore": ".conductor/\n", "src/settings.ts": CLEAN_SOURCE, ...files });
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1] ?? "";
      prompts.push(key);
      const worktree = git(root, ["worktree", "list", "--porcelain"])
        .split("\n")
        .filter((line) => line.startsWith("worktree "))
        .at(-1)
        ?.slice("worktree ".length);
      const files = work[key];
      if (!files || !worktree) return;
      writeFiles(worktree, files);
      commitAll(worktree, `work on ${key}`);
    },
  });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, isolateWorktrees: true } },
    ownerId: "daemon",
    workspaceRoot: root,
    prepareProject: () => undefined,
    testTarget: () => Promise.resolve(null),
  });
  const workspace = conductor.registerWorkspace({ name: "w", rootPath: root });
  if (!workspace) throw new Error("workspace was not registered");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "long plan",
    goal: "g",
    steps: [
      { key: "s1", title: "one", description: "d", acceptance: [] },
      { key: "s2", title: "two", description: "d", dependsOn: ["s1"], acceptance: [] },
    ],
  });
  conductor.submitPlan(plan.id);
  const statusOf = (key: string) => getPlanSteps(db, plan.id).find((step) => step.key === key)?.status;
  const planStatus = () => getPlan(db, plan.id)?.status;
  async function tickUntil(isReached: () => boolean): Promise<void> {
    for (let count = 0; count < 12 && !isReached(); count++) {
      await conductor.tick();
      clock.advance(1000);
    }
    expect(isReached()).toBe(true);
  }
  return { root, db, plan, clock, conductor, prompts, statusOf, planStatus, tickUntil };
}

describe("finished work stays finished", () => {
  test("a step merged to the plan branch is not redone while the plan is still running", async () => {
    const state = setup({ s1: { "src/one.ts": "export const one = 1;\n" } });
    await state.tickUntil(() => state.statusOf("s1") === "done");
    // The plan outlives two re-checks; its work is on the plan branch, not on master yet.
    for (let check = 0; check < 2; check++) {
      state.clock.advance(RECHECK_MS);
      await state.conductor.tick();
    }
    expect(state.statusOf("s1")).toBe("done");
    expect(state.prompts.filter((key) => key === "s1")).toHaveLength(1);
  });

  test("a later step may add a script or a package without undoing the steps before it", async () => {
    const extended = JSON.stringify({ name: "x", scripts: { test: "bun test", lint: "biome check" } });
    const state = setup({ s1: { "package.json": PACKAGE }, s2: { "package.json": extended } });
    await state.tickUntil(() => state.statusOf("s2") === "done");
    state.clock.advance(RECHECK_MS);
    await state.conductor.tick();
    expect(state.statusOf("s1")).toBe("done");
    expect(state.prompts).toEqual(["s1", "s2"]);
  });

  test("a merged plan is history: what happens to the project later never reopens it", async () => {
    const state = setup({ s1: { "package.json": PACKAGE }, s2: { "src/two.ts": "export const two = 2;\n" } });
    await state.tickUntil(() => state.planStatus() === "done");
    await state.conductor.tick();
    writeFiles(state.root, { "package.json": JSON.stringify({ name: "x", scripts: { test: "true" } }) });
    commitAll(state.root, "the owner changes the project");
    state.clock.advance(RECHECK_MS);
    await state.conductor.tick();
    expect(state.planStatus()).toBe("done");
    expect(state.statusOf("s1")).toBe("done");
    expect(state.prompts).toEqual(["s1", "s2"]);
  });

  test("a merged plan an older re-check reopened is put back, and no finished step runs again", async () => {
    const state = setup({
      s1: { "src/one.ts": "export const one = 1;\n" },
      s2: { "src/two.ts": "export const two = 2;\n" },
    });
    await state.tickUntil(() => state.planStatus() === "done");
    await state.conductor.tick();
    state.db
      .query("UPDATE steps SET status = 'stale', stale_reason = 'protected_path_changed' WHERE plan_id = ?")
      .run(state.plan.id);
    state.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(state.plan.id);
    state.clock.advance(RECHECK_MS);
    await state.conductor.tick();
    expect(state.planStatus()).toBe("done");
    expect(state.statusOf("s1")).toBe("done");
    expect(state.prompts).toEqual(["s1", "s2"]);
  });

  test("a check weakened on the plan branch afterwards still reopens the step it guarded", async () => {
    const state = setup(
      { s1: { "src/one.ts": "export const one = 1;\n" } },
      { ".github/workflows/ci.yml": "on: push\n" },
    );
    await state.tickUntil(() => state.statusOf("s1") === "done");
    const branch = getPlan(state.db, state.plan.id)?.branch ?? "";
    git(state.root, ["switch", "-q", branch]);
    writeFiles(state.root, { ".github/workflows/ci.yml": "on: never\n" });
    commitAll(state.root, "switch the build off");
    git(state.root, ["switch", "-q", "master"]);
    await state.conductor.reconcileTruth();
    expect(state.statusOf("s1")).toBe("stale");
  });
});
