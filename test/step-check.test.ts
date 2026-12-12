import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ConductorCheck, runConductorCheck } from "#src/capabilities/enforcement/index.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { CLEAN_SOURCE, commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

const CAST = "export const port = JSON.parse('3') as number;\n";

interface SetupOptions {
  readonly files?: Record<string, string>;
  readonly acceptance?: { kind: "command"; command: string; timeoutMs?: number }[];
  readonly checkTarget?: ConductorCheck;
}

function setup(options: SetupOptions = {}) {
  const root = fixtureRepo({ ".gitignore": ".conductor/\n", "src/settings.ts": CLEAN_SOURCE, ...options.files });
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const prompts: string[] = [];
  const runtime = new FakeRuntime({ onPrompt: (_sessionId, prompt) => prompts.push(prompt) });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon",
    workspaceRoot: root,
    ...(options.checkTarget ? { checkTarget: options.checkTarget } : {}),
  });
  const workspace = conductor.registerWorkspace({ name: "w", rootPath: root });
  if (!workspace) throw new Error("workspace was not registered");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "every step is checked",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "write", acceptance: options.acceptance ?? [] }],
  });
  conductor.submitPlan(plan.id);
  const stepOf = () => {
    const step = getPlanSteps(db, plan.id)[0];
    if (!step) throw new Error("missing step");
    return step;
  };
  const worktreeOf = () => getLatestRunForStep(db, stepOf().id)?.worktree_path ?? "";
  /** Dispatches the step and returns the run's worktree, its turn finished. */
  async function dispatch(): Promise<string> {
    expect(await conductor.dispatchReadySteps()).toBe(1);
    const run = getLatestRunForStep(db, stepOf().id);
    db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(run?.id ?? "");
    db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(stepOf().id);
    return run?.worktree_path ?? "";
  }
  const verify = () => conductor.verifyStep(stepOf());
  const onBranch = (path: string) => {
    const run = Bun.spawnSync(["git", "-C", root, "show", `conductor/${plan.id}:${path}`], { stderr: "ignore" });
    return run.exitCode === 0 ? run.stdout.toString() : null;
  };
  return { root, db, clock, conductor, prompts, stepOf, worktreeOf, dispatch, verify, onBranch };
}

describe("Conductor's own check decides every step", () => {
  test("a step that breaks a rule is sent back with the exact place, and never reaches the plan branch", async () => {
    const state = setup();
    const first = await state.dispatch();
    writeFiles(first, { "src/port.ts": CAST });
    commitAll(first, "cast");
    expect(await state.verify()).toBe(false);
    expect(state.stepOf().status).toBe("repairing");
    expect(state.onBranch("src/port.ts")).toBeNull();

    const second = await state.dispatch();
    expect(state.prompts.at(-1)).toContain("src/port.ts:1:21 CTS-AS");
    writeFiles(second, { "src/port.ts": "export const port = 3;\n" });
    commitAll(second, "no cast");
    expect(await state.verify()).toBe(true);
    expect(state.onBranch("src/port.ts")).toBe("export const port = 3;\n");
  });

  test("a step answers for what it broke, not for what the project already had", async () => {
    const state = setup({ files: { "src/old.ts": CAST } });
    const worktree = await state.dispatch();
    writeFiles(worktree, { "src/new.ts": "export const one = 1;\n" });
    commitAll(worktree, "new file");
    expect(await state.verify()).toBe(true);
  });

  test("a second violation of a rule the project already broke still counts", async () => {
    const state = setup({ files: { "src/old.ts": CAST } });
    const worktree = await state.dispatch();
    writeFiles(worktree, { "src/old.ts": `${CAST}export const other = JSON.parse('4') as number;\n` });
    commitAll(worktree, "one more cast");
    expect(await state.verify()).toBe(false);
  });

  test("a checker that cannot run is waited out; the work is kept and merged once it can", async () => {
    let isBroken = true;
    const state = setup({
      checkTarget: (root, options) => {
        const verdict = runConductorCheck(root, options);
        const diagnostics = [
          { ruleId: "CTS-CHECKER-FAILED", file: ".", line: 1, column: 1, message: "no memory", fixRecipe: "" },
        ];
        return isBroken ? { ...verdict, state: "error", diagnostics } : verdict;
      },
    });
    const worktree = await state.dispatch();
    writeFiles(worktree, { "src/new.ts": "export const one = 1;\n" });
    commitAll(worktree, "new file");
    expect(await state.verify()).toBe(false);
    expect(state.stepOf().status).toBe("verifying");
    expect(existsSync(join(worktree, "src/new.ts"))).toBe(true);
    isBroken = false;
    expect(await state.verify()).toBe(true);
    expect(state.onBranch("src/new.ts")).toBe("export const one = 1;\n");
  });
});

describe("work is never thrown away", () => {
  test("a postponed verification keeps the worktree, so the work is still there to merge", async () => {
    const state = setup({
      acceptance: [{ kind: "command", command: "test -f fast || sleep 5", timeoutMs: 300 }],
    });
    const worktree = await state.dispatch();
    writeFiles(worktree, { "src/new.ts": "export const one = 1;\n" });
    expect(await state.verify()).toBe(false);
    expect(state.stepOf().status).toBe("verifying");
    expect(state.worktreeOf()).toBe(worktree);
    writeFiles(worktree, { fast: "" });
    expect(await state.verify()).toBe(true);
    expect(state.onBranch("src/new.ts")).toBe("export const one = 1;\n");
  });

  test("a repair starts from the work of the attempt before it, committed or not", async () => {
    const state = setup({ acceptance: [{ kind: "command", command: "test -f src/last.ts" }] });
    const first = await state.dispatch();
    writeFiles(first, { "src/one.ts": "export const one = 1;\n" });
    commitAll(first, "half of it");
    writeFiles(first, { "src/two.ts": "export const two = 2;\n" });
    git(first, ["rm", "-q", "src/settings.ts"]);
    expect(await state.verify()).toBe(false);

    const second = await state.dispatch();
    expect(second).not.toBe(first);
    expect(existsSync(first)).toBe(false);
    expect(readFileSync(join(second, "src/one.ts"), "utf8")).toContain("one = 1");
    expect(readFileSync(join(second, "src/two.ts"), "utf8")).toContain("two = 2");
    expect(existsSync(join(second, "src/settings.ts"))).toBe(false);
    writeFiles(second, { "src/last.ts": "export const last = 3;\n" });
    expect(await state.verify()).toBe(true);
    expect(state.onBranch("src/two.ts")).toBe("export const two = 2;\n");
    expect(state.onBranch("src/settings.ts")).toBeNull();
  });

  test("a step that used up its attempts keeps its work for the next level", async () => {
    const state = setup();
    const worktree = await state.dispatch();
    writeFiles(worktree, { "src/one.ts": "export const one = 1;\n" });
    state.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(state.stepOf().id);
    state.conductor.reapWorktrees();
    expect(existsSync(worktree)).toBe(false);
    state.db.query("UPDATE runs SET status = 'failed' WHERE step_id = ?").run(state.stepOf().id);
    state.db.query("UPDATE steps SET status = 'ready' WHERE id = ?").run(state.stepOf().id);
    expect(readFileSync(join(await state.dispatch(), "src/one.ts"), "utf8")).toContain("one = 1");
  });

  test("a lock left by a killed git command does not lose the work", async () => {
    const state = setup({ acceptance: [{ kind: "command", command: "false" }] });
    const first = await state.dispatch();
    writeFiles(first, { "src/one.ts": "export const one = 1;\n" });
    const gitFolder = Bun.spawnSync(["git", "-C", first, "rev-parse", "--absolute-git-dir"]).stdout.toString().trim();
    writeFiles(gitFolder, { "index.lock": "" });
    expect(await state.verify()).toBe(false);
    expect(existsSync(join(await state.dispatch(), "src/one.ts"))).toBe(true);
  });

  test("work that no longer fits the plan branch starts clean and tells the agent where the old version is", async () => {
    const state = setup({ acceptance: [{ kind: "command", command: "false" }] });
    const first = await state.dispatch();
    writeFiles(first, { "src/settings.ts": "export const mine = 1;\n" });
    expect(await state.verify()).toBe(false);
    const planId = state.stepOf().plan_id;
    git(state.root, ["checkout", "-q", "-B", `conductor/${planId}`]);
    writeFiles(state.root, { "src/settings.ts": "export const theirs = 2;\n" });
    commitAll(state.root, "another step");
    git(state.root, ["checkout", "-q", "--detach"]);
    const second = await state.dispatch();
    expect(readFileSync(join(second, "src/settings.ts"), "utf8")).toContain("theirs");
    expect(state.prompts.at(-1)).toContain(`git show refs/conductor/work/${state.stepOf().id}`);
  });

  test("finished and cancelled steps leave no saved work behind", async () => {
    const state = setup({ acceptance: [{ kind: "command", command: "test -f src/last.ts" }] });
    const savedRefs = () =>
      Bun.spawnSync(["git", "-C", state.root, "for-each-ref", "refs/conductor/work/"]).stdout.toString();
    writeFiles(await state.dispatch(), { "src/one.ts": "export const one = 1;\n" });
    expect(await state.verify()).toBe(false);
    const second = await state.dispatch();
    expect(savedRefs()).toContain(state.stepOf().id);
    writeFiles(second, { "src/last.ts": "export const last = 1;\n" });
    expect(await state.verify()).toBe(true);
    expect(savedRefs()).toBe("");
  });
});
