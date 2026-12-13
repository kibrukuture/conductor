import { describe, expect, test } from "bun:test";
import { validatePlanSteps } from "#src/capabilities/plans/application/validate-plan.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { finishPlan } from "#src/capabilities/truth/index.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const WORK_STEP = {
  key: "one",
  title: "one",
  description: "do the work",
  acceptance: [{ kind: "command", command: "true" }],
};

describe("work-only plans", () => {
  test("a work-only plan finishes through the engine", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "work",
      goal: "work",
      steps: [WORK_STEP],
    });
    ctx.db.query("UPDATE steps SET status = 'done' WHERE plan_id = ?").run(plan.id);
    ctx.db
      .query("UPDATE plans SET status = 'active', final_check_status = 'passed', base_commit = 'base-sha' WHERE id = ?")
      .run(plan.id);

    const outcome = await finishPlan({
      db: ctx.db,
      planId: plan.id,
      now: ctx.clock.now(),
      waitMs: 0,
      isProven: () => true,
      port: {
        openOrFind: (input) => Promise.resolve({ number: 1, headSha: input.headSha, url: "https://example/1" }),
        gateState: () => Promise.resolve("success"),
        merge: () => Promise.resolve("merge-sha"),
        deleteBranch: () => Promise.resolve(),
      },
      repo: {
        fetch: () => undefined,
        pushBranch: () => undefined,
        branchHead: () => "head-sha",
        isAncestor: () => true,
        deleteLocal: () => undefined,
      },
    });

    expect(outcome.merged).toBe(true);
    const done = mustExist(getPlan(ctx.db, plan.id), "plan");
    expect(done.finish_status).toBe("merged");
    expect(done.status).toBe("done");
  });

  test("an acceptance that needs a forbidden file is rejected; a similar name is not", () => {
    const stepWith = (criterion: { kind: string; command?: string; path?: string }) => [
      { ...WORK_STEP, acceptance: [criterion] },
    ];
    const refused = [
      { kind: "command", command: "test -s types/dateformat.d.ts && grep -q x types/dateformat.d.ts" },
      { kind: "command", command: "grep -q 'x' 'types/a.d.mts'" },
      { kind: "file", path: "src/styles.d.css.ts" },
    ];
    for (const criterion of refused) expect(() => validatePlanSteps(stepWith(criterion))).toThrow("never accepts");
    const allowed = [
      { kind: "command", command: "bun test test/word.ts" },
      { kind: "file", path: "src/d.ts" },
      { kind: "file", path: "src/dated.ts" },
    ];
    for (const criterion of allowed) expect(() => validatePlanSteps(stepWith(criterion))).not.toThrow();
  });

  test("a handover step is rejected before it can run", () => {
    expect(() =>
      validatePlanSteps([
        {
          key: "merge-gate",
          title: "Merge the plan",
          description: "wait for the gate and merge",
          acceptance: [{ kind: "command", command: "true" }],
        },
      ]),
    ).toThrow("engine owns");
    expect(() =>
      validatePlanSteps([
        {
          key: "work",
          title: "Open the pull request",
          description: "open the pull request",
          acceptance: [{ kind: "command", command: "true" }],
        },
      ]),
    ).toThrow("engine owns");
  });

  test("a work step that mentions merge in its description is allowed", () => {
    expect(() =>
      validatePlanSteps([
        {
          key: "resolver",
          title: "Fix the merge resolver",
          description: "fix the merge logic",
          acceptance: [{ kind: "command", command: "true" }],
        },
      ]),
    ).not.toThrow();
  });

  test("the planning prompt keeps steps work-only", async () => {
    let captured = "";
    const runtime = new FakeRuntime({
      now: () => 1_700_000_000_000,
      onPrompt: (_sessionId, prompt) => {
        captured = prompt;
      },
    });
    const ctx = makeCtx({ runtime, attach: true });
    await ctx.conductor.proposePlan({ sessionId: ctx.sessionId, goal: "build the thing" });
    expect(captured).toContain("part of the plan contract");
    expect(captured).toContain("filled by the engine");
  });
});
