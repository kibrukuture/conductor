import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createDraftPlan,
  type PlanProposal,
  parsePlanProposal,
  validateProposal,
  WORK_ONLY_RULE,
} from "#src/agent/planner.ts";
import { getPlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const STEP = {
  key: "one",
  title: "first",
  description: "do the work",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

const PROPOSAL: PlanProposal = {
  title: "planner finish contract",
  goal: "keep the finish engine-owned",
  steps: [STEP],
};

function fenced(value: unknown): string {
  return `Plan:\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;
}

function git(root: string, args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function initRepo(root: string, withCommit: boolean): void {
  git(root, ["init", "-b", "master"]);
  if (!withCommit) return;
  git(root, ["add", "-A"]);
  git(root, [
    "-c",
    "user.email=test@conductor.local",
    "-c",
    "user.name=Conductor",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  ]);
}

function documentOf(ctx: TestCtx, planId: string): string {
  const plan = mustExist(getPlan(ctx.db, planId), "plan");
  const step = mustExist(getPlanSteps(ctx.db, planId)[0], "step");
  const relative = ctx.conductor.writePlanDocument(plan, step, ctx.root);
  return readFileSync(join(ctx.root, relative), "utf8");
}

describe("the planner finish contract", () => {
  test("the planner is told the finish is part of the contract and may not add it", () => {
    expect(WORK_ONLY_RULE).toContain("part of the plan contract");
    expect(WORK_ONLY_RULE).toContain("filled by the engine");
    const handover: PlanProposal = {
      ...PROPOSAL,
      steps: [{ ...STEP, key: "merge", title: "merge the pull request" }],
    };
    expect(() => validateProposal(handover)).toThrow(/handover/);
  });

  test("a planner finish object may only declare none and the record is filled as none", () => {
    const ctx = makeCtx({ attach: true });
    const parsed = parsePlanProposal(fenced({ ...PROPOSAL, finish: { status: "none" } }));
    expect(parsed.finish).toEqual({ status: "none" });
    const plan = createDraftPlan(ctx.conductor.db, (input) => ctx.conductor.createPlan(input), ctx.sessionId, parsed);
    expect(mustExist(getPlanFinish(ctx.db, plan.id), "finish record").finish_status).toBe("none");
    expect(() => validateProposal({ ...PROPOSAL, finish: { status: "merged" } })).toThrow(/engine-owned/);
    expect(() =>
      ctx.conductor.createPlan({
        sessionId: ctx.sessionId,
        title: "bad finish",
        goal: "bad finish",
        steps: [STEP],
        finish: { status: "pending" },
      }),
    ).toThrow(/engine-owned/);
  });

  test("a plan in a repository records its branch, master base and none finish", () => {
    const ctx = makeCtx({ attach: true });
    initRepo(ctx.root, true);
    const headCommit = git(ctx.root, ["rev-parse", "HEAD"]);
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "repo plan",
      goal: "record the base",
      steps: [STEP],
    });
    expect(plan.branch).toBe(`conductor/${plan.id}`);
    expect(plan.base_commit).toBe(headCommit);
    expect(mustExist(getPlanFinish(ctx.db, plan.id), "finish record").finish_status).toBe("none");
    const doc = documentOf(ctx, plan.id);
    expect(doc).toContain("## Finish (engine-owned)");
    expect(doc).toContain("Status: none");
    expect(doc).toContain(`base ${headCommit.slice(0, 12)}`);
  });

  test("a plan in a repository with no master base is refused", () => {
    const ctx = makeCtx({ attach: true });
    initRepo(ctx.root, false);
    expect(() =>
      ctx.conductor.createPlan({
        sessionId: ctx.sessionId,
        title: "no base",
        goal: "no base",
        steps: [STEP],
      }),
    ).toThrow(/base|branch|master/);
  });

  test("outside a repository the no-base exception is explicit in the document", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "no repo",
      goal: "no repo",
      steps: [STEP],
    });
    expect(plan.base_commit).toBeNull();
    const doc = documentOf(ctx, plan.id);
    expect(doc).toContain("no base: workspace outside a repository");
    expect(doc).toContain("## Finish (engine-owned)");
    expect(mustExist(getPlanFinish(ctx.db, plan.id), "finish record").finish_status).toBe("none");
  });
});
