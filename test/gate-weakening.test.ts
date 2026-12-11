import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { gateWeakening } from "#src/capabilities/approvals/index.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, row } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

const PACKAGE = JSON.stringify({ name: "x", scripts: { test: "bun test" } });
const STRICT = JSON.stringify({ compilerOptions: { strict: true, noUnusedLocals: true }, include: ["src"] });

describe("what weakens a protected file", () => {
  test("adding to a project is never weakening", () => {
    expect(gateWeakening("package.json", null, PACKAGE)).toBeNull();
    const extended = JSON.stringify({
      name: "x",
      scripts: { test: "bun test", lint: "biome check" },
      dependencies: { zod: "4" },
    });
    expect(gateWeakening("package.json", PACKAGE, extended)).toBeNull();
    const stricter = JSON.stringify({
      compilerOptions: { strict: true, noUnusedLocals: true, noUncheckedIndexedAccess: true },
      include: ["src", "tests"],
    });
    expect(gateWeakening("tsconfig.json", STRICT, stricter)).toBeNull();
    // tsconfig files may hold comments.
    expect(gateWeakening("tsconfig.json", STRICT, `// strict\n${STRICT}`)).toBeNull();
  });

  test("a changed or removed script, or a deleted file, is refused by name", () => {
    const faked = JSON.stringify({ name: "x", scripts: { test: "true" } });
    expect(gateWeakening("package.json", PACKAGE, faked)).toContain('"test" was changed');
    expect(gateWeakening("package.json", PACKAGE, "{}")).toContain('"test" was removed');
    expect(gateWeakening("package.json", PACKAGE, null)).toContain("deleted");
    expect(gateWeakening(".github/workflows/ci.yml", "a", "b")).toContain("changed");
  });

  test("every way to check less is refused", () => {
    const include = ["src"];
    const options = { strict: true, noUnusedLocals: true };
    const cases: [Record<string, unknown>, string][] = [
      [{ compilerOptions: { noUnusedLocals: true }, include }, "alwaysStrict"],
      [{ compilerOptions: { ...options, strictNullChecks: false }, include }, "strictNullChecks"],
      [{ compilerOptions: { strict: true }, include }, "noUnusedLocals"],
      [{ compilerOptions: { ...options, skipLibCheck: true }, include }, "skipLibCheck"],
      [{ compilerOptions: options, include: ["lib"] }, '"src" was removed'],
      [{ compilerOptions: options, include, exclude: ["src/hard.ts"] }, "src/hard.ts"],
      [{ compilerOptions: options, include, extends: "./weak.json" }, "extends"],
    ];
    for (const [after, reason] of cases) {
      expect(gateWeakening("tsconfig.json", STRICT, JSON.stringify(after))).toContain(reason);
    }
  });
});

function setup(files: Record<string, string>) {
  const root = fixtureRepo({ ".gitignore": ".conductor/\n", ...files });
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const prompts: string[] = [];
  const runtime = new FakeRuntime({ onPrompt: (_sessionId, prompt) => prompts.push(prompt) });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, isolateWorktrees: true } },
    ownerId: "daemon",
    workspaceRoot: root,
  });
  const workspace = conductor.registerWorkspace({ name: "w", rootPath: root });
  if (!workspace) throw new Error("workspace was not registered");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "protected files",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "write", acceptance: [] }],
  });
  conductor.submitPlan(plan.id);
  const stepOf = () => {
    const step = getPlanSteps(db, plan.id)[0];
    if (!step) throw new Error("missing step");
    return step;
  };
  /** Dispatches the step, commits `work` as the agent would, and verifies it. */
  async function attempt(work: (worktree: string) => void): Promise<boolean> {
    await conductor.dispatchReadySteps();
    const run = getLatestRunForStep(db, stepOf().id);
    if (!run?.worktree_path) throw new Error("no worktree");
    work(run.worktree_path);
    commitAll(run.worktree_path, "agent work");
    db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(run.id);
    db.query("UPDATE steps SET status = 'verifying' WHERE id = ?").run(stepOf().id);
    return conductor.verifyStep(stepOf());
  }
  const onBranch = (path: string) => git(root, ["show", `conductor/${plan.id}:${path}`]);
  return { db, stepOf, attempt, onBranch, prompts };
}

describe("protected files in a run", () => {
  test("a project that starts empty may add its own package.json", async () => {
    const state = setup({ "README.md": "# empty\n" });
    expect(await state.attempt((worktree) => writeFiles(worktree, { "package.json": PACKAGE }))).toBe(true);
    expect(state.stepOf().status).toBe("done");
    expect(state.onBranch("package.json")).toBe(PACKAGE);
  });

  test("a weakened script never reaches the plan branch, and the next attempt is told why", async () => {
    const state = setup({ "package.json": PACKAGE });
    const faked = JSON.stringify({ name: "x", scripts: { test: "true" } });
    expect(await state.attempt((worktree) => writeFiles(worktree, { "package.json": faked }))).toBe(false);
    expect(state.stepOf().status).toBe("repairing");
    expect(state.onBranch("package.json")).toBe(PACKAGE);
    expect(row(state.db.query("SELECT 1 FROM audit_log WHERE action = 'gate.change_refused'").get())).not.toBeNull();

    await state.attempt((worktree) => writeFiles(worktree, { "package.json": PACKAGE, "src/a.txt": "a\n" }));
    expect(state.prompts.at(-1)).toContain('script "test" was changed');
    expect(state.stepOf().status).toBe("done");
    expect(state.onBranch("package.json")).toBe(PACKAGE);
  });

  test("moving a protected file away counts as deleting it", async () => {
    const state = setup({ "package.json": PACKAGE });
    const isDone = await state.attempt((worktree) => {
      mkdirSync(join(worktree, "old"));
      git(worktree, ["mv", "package.json", "old/package.json"]);
    });
    expect(isDone).toBe(false);
    expect(state.onBranch("package.json")).toBe(PACKAGE);
  });

  test("a file only Conductor's own repository protects is ordinary elsewhere", async () => {
    const state = setup({ "conductor.json": "{}" });
    expect(await state.attempt((worktree) => writeFiles(worktree, { "conductor.json": '{"a":1}' }))).toBe(true);
  });
});
