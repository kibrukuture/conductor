import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { filesToClean, storedAcceptance } from "#src/agent/acceptance.ts";
import { parsePlanProposal, validateProposal } from "#src/agent/planner.ts";
import { runConductorCheck, type TestFailure } from "#src/capabilities/enforcement/index.ts";
import {
  getPlan,
  getPlanSteps,
  listUnfinishedIdeas,
  planSteps,
  readLeftFindings,
  submitIdea,
} from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { commitAll, fixtureRepo, git, writeFiles } from "#test/enforcement-fixtures.ts";

const roots: string[] = [];
const OLD_TOTAL = 'import { rate } from "./rate";\nexport const total = (n: number) => (n * rate) as number;\n';
const NEW_TOTAL =
  'import { rate } from "#src/rate.ts";\n\nexport function total(count: number): number {\n  return count * rate;\n}\n';
const OLD_PROJECT = {
  ".gitignore": "node_modules/\n",
  "package.json": JSON.stringify({ name: "old", devDependencies: { "@types/bun": "^1.4.5" } }),
  "src/rate.ts": "export const rate: number = 3 as number;\n",
  "src/total.ts": OLD_TOTAL,
  "test/total.test.ts":
    'import { expect, test } from "bun:test";\nimport { total } from "../src/total";\ntest("total", () => {\n  expect(total(2)).toBe(6);\n});\n',
};
const CLEAN_RATE = { "src/rate.ts": "export const rate = 3;\n" };
const CLEAN_TOTAL = { "src/total.ts": NEW_TOTAL };

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** An old project, and a fake agent that writes `work(prompt)` into the folder it was given. */
function oldProject(
  work: (prompt: string) => Record<string, string> | null,
  options: { files?: Record<string, string>; testTarget?: (root: string, ref: string) => TestFailure | null } = {},
) {
  const root = fixtureRepo(options.files ?? OLD_PROJECT);
  roots.push(root);
  // Installed already, so no check has to ask a registry.
  mkdirSync(join(root, "node_modules/@types"), { recursive: true });
  symlinkSync(
    dirname(Bun.resolveSync("@types/bun/package.json", import.meta.dir)),
    join(root, "node_modules/@types/bun"),
  );
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      const folder = /Work in (\S+) on branch/.exec(prompt)?.[1];
      if (!folder) return;
      prompts.push(/## Current step\n([\w-]+):/.exec(prompt)?.[1] ?? "");
      writeFiles(folder, work(prompt) ?? {});
    },
  });
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    config: { ...DEFAULT_CONFIG },
    ownerId: "daemon",
    workspaceRoot: root,
    testTarget: (target, ref) => Promise.resolve(options.testTarget?.(target, ref) ?? null),
  });
  conductor.registerWorkspace({ name: "w", rootPath: root });
  conductor.canStartCleanUp = true;
  async function tickUntil(isReached: () => boolean, limit = 40): Promise<void> {
    for (let count = 0; count < limit && !isReached(); count++) {
      await conductor.tick();
      clock.advance(1000);
    }
    expect(isReached()).toBe(true);
  }
  const cleanUpPlan = () => {
    const task = listUnfinishedIdeas(conductor)[0];
    return task?.plan_id ? getPlan(db, task.plan_id) : null;
  };
  return { root, db, clock, conductor, prompts, tickUntil, cleanUpPlan };
}

describe("an old project is cleaned up by Conductor itself", () => {
  test("small steps, merged to the main branch, until the check finds nothing", async () => {
    const state = oldProject((prompt) => ({
      ...(prompt.includes("src/rate.ts") ? CLEAN_RATE : {}),
      ...(prompt.includes("src/total.ts") ? CLEAN_TOTAL : {}),
    }));
    await state.tickUntil(() => state.cleanUpPlan() !== null);
    const plan = mustExist(state.cleanUpPlan(), "plan");
    expect(plan.title).toStartWith("Clean up old code: ");
    expect(getPlanSteps(state.db, plan.id).map((step) => step.key)).toEqual(["clean-0", "clean-1"]);
    expect(readLeftFindings(state.db, state.root)?.count).toBeGreaterThan(0);
    await state.tickUntil(() => readLeftFindings(state.db, state.root)?.count === 0);
    expect(runConductorCheck(state.root, { ref: "master" }).diagnostics).toEqual([]);
    expect(git(state.root, ["show", "master:test/total.test.ts"])).toContain('"#src/total.ts"');
    // Clean once, it is not looked at again until the code changes.
    const promptCount = state.prompts.length;
    for (let count = 0; count < 3; count++) await state.conductor.tick();
    expect(state.prompts).toHaveLength(promptCount);
    expect(listUnfinishedIdeas(state.conductor)).toEqual([]);
  }, 60_000);

  test("a step is not done while one of its files still has a finding", async () => {
    const state = oldProject(() => CLEAN_RATE);
    await state.tickUntil(() => state.prompts.filter((key) => key === "clean-1").length >= 2);
    const plan = mustExist(state.cleanUpPlan(), "plan");
    expect(getPlanSteps(state.db, plan.id).find((step) => step.key === "clean-1")?.status).not.toBe("done");
  }, 60_000);

  test("a file no agent manages is left, and the same code is not tried again", async () => {
    const state = oldProject(() => ({}));
    await state.tickUntil(() => state.cleanUpPlan() !== null);
    const plan = mustExist(state.cleanUpPlan(), "plan");
    await state.tickUntil(() => state.prompts.includes("clean-1"));
    state.db.query("UPDATE steps SET attempt_count = 8 WHERE plan_id = ? AND key = 'clean-1'").run(plan.id);
    await state.tickUntil(() => getPlan(state.db, plan.id)?.status === "done");
    // The setup was merged. What is left is planned once more as the last of all, and then never again.
    for (let round = 0; round < 3; round++) {
      await state.conductor.tick();
      state.db.query("UPDATE steps SET attempt_count = 8 WHERE key = 'clean-1' AND status = 'running'").run();
    }
    await state.tickUntil(() => listUnfinishedIdeas(state.conductor).length === 0);
    const promptCount = state.prompts.length;
    for (let count = 0; count < 5; count++) await state.conductor.tick();
    expect(state.prompts).toHaveLength(promptCount);
    expect(readLeftFindings(state.db, state.root)?.count).toBeGreaterThan(0);
  }, 60_000);

  test("a project without a line of TypeScript or JavaScript has nothing to clean", async () => {
    const state = oldProject(() => ({}), { files: { "README.md": "notes\n" } });
    for (let count = 0; count < 3; count++) await state.conductor.tick();
    expect(listUnfinishedIdeas(state.conductor)).toEqual([]);
    expect(readLeftFindings(state.db, state.root)?.count).toBe(0);
  });
});

describe("the owner's order goes first", () => {
  test("a clean-up ends when an order comes in, and what it finished is merged", async () => {
    const state = oldProject(() => ({}));
    await state.tickUntil(() => state.prompts.includes("clean-1"));
    const plan = mustExist(state.cleanUpPlan(), "plan");
    submitIdea(state.conductor, "add a discount");
    await state.tickUntil(() => getPlan(state.db, plan.id)?.status === "done");
    expect(getPlanSteps(state.db, plan.id).map((step) => step.status)).toEqual(["done", "cancelled"]);
    expect(git(state.root, ["show", "master:src/total.ts"])).toContain('"#src/rate.ts"');
    expect(listUnfinishedIdeas(state.conductor).map((task) => task.title)).toEqual(["add a discount"]);
  }, 60_000);

  test("a clean-up with nothing finished is dropped, and no new one starts", async () => {
    const state = oldProject(() => ({}));
    await state.tickUntil(() => state.cleanUpPlan() !== null);
    const plan = mustExist(state.cleanUpPlan(), "plan");
    submitIdea(state.conductor, "add a discount");
    await state.conductor.advanceCleanUp();
    expect(getPlan(state.db, plan.id)?.status).toBe("cancelled");
    for (let count = 0; count < 3; count++) await state.conductor.advanceCleanUp();
    expect(listUnfinishedIdeas(state.conductor).map((task) => task.title)).toEqual(["add a discount"]);
  });

  test("a run for one order starts no clean-up", async () => {
    const state = oldProject(() => ({}));
    state.conductor.canStartCleanUp = false;
    for (let count = 0; count < 3; count++) await state.conductor.tick();
    expect(listUnfinishedIdeas(state.conductor)).toEqual([]);
  });
});

describe("an order in an old project answers for its own work", () => {
  const OLD_FAILURE: TestFailure = {
    ruleId: "CTS-TESTS-FAILED",
    file: ".",
    line: 1,
    column: 1,
    message: "1 fail",
    fixRecipe: "",
    failedTests: ["old one"],
    failCount: 1,
  };

  async function runOrder(files: Record<string, string>, headFailure: TestFailure | null = null) {
    const state = oldProject(() => files, {
      testTarget: (root, ref) =>
        git(root, ["rev-parse", ref]) === git(root, ["rev-parse", "master"]) ? OLD_FAILURE : headFailure,
    });
    state.conductor.canStartCleanUp = false;
    const workspace = mustExist(state.conductor.registerWorkspace({ name: "w", rootPath: state.root }), "workspace");
    const session = state.conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    state.conductor.attachSession(session.id, "tester");
    const plan = state.conductor.createPlan({
      sessionId: session.id,
      title: "order",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [{ kind: "command", command: "bun test" }] }],
    });
    state.conductor.submitPlan(plan.id);
    const isWorking = () =>
      getPlan(state.db, plan.id)?.status === "active" && getPlanSteps(state.db, plan.id).length === 1;
    for (let count = 0; count < 15 && isWorking(); count++) {
      await state.conductor.tick();
      state.clock.advance(1000);
    }
    return { state, plan, keys: getPlanSteps(state.db, plan.id).map((step) => step.key) };
  }

  test("old findings and old failing tests do not hold it up, and the rest is counted", async () => {
    const { state, plan } = await runOrder({ "src/tax.ts": "export const tax = 2;\n" }, OLD_FAILURE);
    expect(getPlan(state.db, plan.id)?.status).toBe("done");
    expect(readLeftFindings(state.db, state.root)?.count).toBeGreaterThan(0);
  }, 60_000);

  test("a test that failed for the first time does", async () => {
    const failure = { ...OLD_FAILURE, failedTests: ["old one", "new one"], failCount: 2 };
    const { state, plan, keys } = await runOrder({ "src/tax.ts": "export const tax = 2;\n" }, failure);
    expect(getPlan(state.db, plan.id)?.status).toBe("active");
    expect(keys).toContain("final-repair-1");
  }, 60_000);

  test("one more finding of a kind the file already has does", async () => {
    const { state, plan } = await runOrder({
      "src/total.ts": `${OLD_TOTAL}export const again = total(1) as number;\n`,
    });
    expect(getPlanSteps(state.db, plan.id)[0]?.status).not.toBe("done");
  }, 60_000);
});

describe("the plan of a clean-up", () => {
  const finding = (file: string) => ({ ruleId: "CTS-AS", file, line: 1, column: 1, message: "m", fixRecipe: "f" });
  const survey = { importerCounts: new Map([["src/core/a.ts", 9]]), testFailure: null, isSetupNew: false };

  test("most imported first, small groups of one folder, the files nobody managed last", () => {
    const files = [
      "src/b.ts",
      ...["1", "2", "3", "4", "5", "6"].map((name) => `src/many/f${name}.ts`),
      "src/core/a.ts",
      "src/core/z.ts",
    ];
    const { steps, fileCount } = planSteps({
      ...survey,
      diagnostics: files.map(finding),
      stuckFiles: new Set(["src/b.ts"]),
    });
    expect(fileCount).toBe(9);
    expect(steps.map((step) => filesToClean(storedAcceptance(JSON.stringify(step.acceptance))))).toEqual([
      ["src/core/a.ts", "src/core/z.ts"],
      ["src/many/f1.ts", "src/many/f2.ts", "src/many/f3.ts", "src/many/f4.ts", "src/many/f5.ts"],
      ["src/many/f6.ts"],
      ["src/b.ts"],
    ]);
  });

  test("a huge project is cleaned six steps at a time", () => {
    const diagnostics = Array.from({ length: 40 }, (_unused, index) => finding(`src/part${index}/a.ts`));
    expect(planSteps({ ...survey, diagnostics, stuckFiles: new Set() }).steps).toHaveLength(6);
  });

  test("only Conductor may plan with `clean`", () => {
    const steps = [{ key: "a", title: "A", description: "d", acceptance: [{ kind: "clean", files: [] }] }];
    const reply = `\`\`\`json\n${JSON.stringify({ title: "T", goal: "G", steps })}\n\`\`\``;
    expect(() => validateProposal(parsePlanProposal(reply))).toThrow("only Conductor plans with");
  });
});

test("a commit that only moves old code is no new finding", () => {
  const root = fixtureRepo({ "src/rate.ts": OLD_PROJECT["src/rate.ts"] });
  roots.push(root);
  writeFiles(root, { "src/rate.ts": `\n\n${OLD_PROJECT["src/rate.ts"]}` });
  commitAll(root, "moved");
  const before = runConductorCheck(root, { ref: "HEAD~1" }).diagnostics.map((entry) => entry.message);
  expect(runConductorCheck(root, { ref: "HEAD" }).diagnostics.map((entry) => entry.message)).toEqual(before);
});
