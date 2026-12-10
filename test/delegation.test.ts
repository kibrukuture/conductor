import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StepInput } from "#src/capabilities/plans/index.ts";
import { getPlan, getPlanSteps, listPlans } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonRecord, listIn, textIn, toolResultOf } from "#test/helpers.ts";

function setup(_options: { childSucceeds?: boolean } = {}) {
  const db = openDatabase(":memory:");
  const clock = FixedClock ? new FixedClock(1_700_000_000_000) : null;
  return { db, clock };
}

function harness(options: { childSucceeds?: boolean } = {}) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-delegate-"));
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      prompts.push(prompt);
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
      if (key === "c1") writeFileSync(join(root, "child.txt"), options.childSucceeds === false ? "bad" : "done");
    },
  });
  runtime.addSession("rt-1", "ws");
  const config = {
    ...DEFAULT_CONFIG,
    policy: {
      ...DEFAULT_CONFIG.policy,
      escalation: { ...DEFAULT_CONFIG.policy.escalation, enabled: false },
    },
  };
  const conductor = new Conductor({ db, clock, runtime, config, ownerId: "daemon-a", workspaceRoot: root });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "d", rootPath: root }),
    "conductor.registerWorkspace({ name:  d , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, conductor, workspace, session, prompts, root };
}

function delegateStep(overrides: Partial<StepInput> = {}): StepInput {
  return {
    key: "parent",
    title: "expand the work",
    description: "delegate to a child plan",
    acceptance: [{ kind: "file", path: "child.txt", contains: "done" }],
    maxAttempts: 1,
    delegate: {
      title: "child plan",
      goal: "do the child work",
      steps: [
        {
          key: "c1",
          title: "child work",
          description: "write child.txt",
          acceptance: [{ kind: "file", path: "child.txt", contains: "done" }],
          maxAttempts: 1,
        },
      ],
    },
    ...overrides,
  };
}

describe("sub-plan delegation", () => {
  test("a delegate step creates a child plan that runs first, then the parent verifies", async () => {
    const ctx = harness();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "parent plan",
      goal: "g",
      steps: [delegateStep()],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");

    await ctx.conductor.tick(); // expands the delegate
    const child = mustExist(
      listPlans(ctx.db).find((p) => p.parent_plan_id === plan.id),
      "listPlans(ctx.db).find((p) => p.parent_plan_id ===",
    );
    expect(child).toBeDefined();
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").child_plan_id).toBe(
      child.id,
    );
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("running");
    expect(ctx.prompts.length).toBe(0); // the parent sent nothing

    for (let i = 0; i < 12 && getPlan(ctx.db, plan.id)?.status !== "done"; i++) await ctx.conductor.tick();

    expect(mustExist(getPlan(ctx.db, child.id), "getPlan(ctx.db, child.id)").status).toBe("done");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("done");
    // Only the child ever produced a run.
    const parentRuns = listRuns(ctx.db).filter(
      (run) => run.step_id === mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").id,
    );
    expect(parentRuns.length).toBe(0);
    expect(ctx.prompts.length).toBe(1);
  });

  test("a blocked child blocks the parent", async () => {
    const ctx = harness({ childSucceeds: false });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "parent plan",
      goal: "g",
      steps: [delegateStep()],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    for (let i = 0; i < 10 && getPlan(ctx.db, plan.id)?.status === "active"; i++) await ctx.conductor.tick();
    const child = mustExist(
      listPlans(ctx.db).find((p) => p.parent_plan_id === plan.id),
      "listPlans(ctx.db).find((p) => p.parent_plan_id ===",
    );
    expect(mustExist(getPlan(ctx.db, child.id), "getPlan(ctx.db, child.id)").status).toBe("blocked");
    const parentStep = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    expect(["blocked", "repairing"]).toContain(parentStep.status);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("blocked");
  });

  test("plan_get exposes children over MCP", async () => {
    const ctx = harness();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "parent plan",
      goal: "g",
      steps: [delegateStep()],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    const { handleMcpMessage } = await import("#src/app/mcp.ts");
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "conductor_plan_get", arguments: { planId: plan.id } },
    });
    const body = jsonRecord(mustExist(toolResultOf(response?.result).content[0], "response.content[0]").text);
    expect(listIn(body, "children").length).toBe(1);
    expect(textIn(recordOf(listIn(body, "children")[0]), "parent_step_id")).toBe(
      mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").id,
    );
  });
});

void setup;
