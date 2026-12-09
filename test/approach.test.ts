import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { setStewardPaused } from "#src/capabilities/steward/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonRecord, textIn, toolResultOf } from "#test/helpers.ts";

function setup(options: { requireApproachPolicy?: boolean; onPrompt?: (key: string, root: string) => void } = {}) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-approach-"));
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      prompts.push(prompt);
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1] ?? "";
      options.onPrompt?.(key, root);
    },
  });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      policy: {
        ...DEFAULT_CONFIG.policy,
        requireApproach: options.requireApproachPolicy ?? false,
        repoGateCommand: "true",
      },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "a", rootPath: root }),
    "conductor.registerWorkspace({ name:  a , rootPath:",
  );
  setStewardPaused(db, workspace.id, true, clock.now());
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, root, session, prompts };
}

const STEPS = [
  {
    key: "s1",
    title: "first",
    description: "write a",
    acceptance: [{ kind: "file" as const, path: "a.txt", contains: "one" }],
  },
  {
    key: "s2",
    title: "second",
    description: "write b",
    acceptance: [{ kind: "file" as const, path: "b.txt", contains: "two" }],
  },
];

describe("approach step", () => {
  test("it is first and every other step depends on it", () => {
    const ctx = setup();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: STEPS,
      requireApproach: true,
    });
    const steps = getPlanSteps(ctx.db, plan.id);
    expect(mustExist(steps[0], "steps[0]").key).toBe("__approach");
    for (const step of steps.slice(1)) {
      expect(JSON.parse(step.depends_on_json)).toContain("__approach");
    }
  });

  test("the policy supplies the default", () => {
    const ctx = setup({ requireApproachPolicy: true });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.session.id, title: "p", goal: "g", steps: STEPS });
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "approach step").key).toBe("__approach");
  });

  test("nothing else dispatches before the approach is done, and the approach file is in later prompts", async () => {
    const ctx = setup({
      onPrompt: (key, root) => {
        if (key === "__approach")
          writeFileSync(join(root, ".conductor", "approach.md"), "1. read\n2. change store\n3. test");
        if (key === "s1") writeFileSync(join(root, "a.txt"), "one");
      },
    });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: STEPS,
      requireApproach: true,
      finalCheck: [{ kind: "command", command: "bun -e 'process.exit(1)'" }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");

    await ctx.conductor.tick();
    const afterFirst = getPlanSteps(ctx.db, plan.id);
    expect(
      mustExist(
        afterFirst.find((s) => s.key === "__approach"),
        "afterFirst.find((s) => s.key ===  __approach )",
      ).status,
    ).not.toBe("pending");
    expect(
      mustExist(
        afterFirst.find((s) => s.key === "s1"),
        "afterFirst.find((s) => s.key ===  s1 )",
      ).status,
    ).toBe("pending");

    for (let i = 0; i < 6; i++) await ctx.conductor.tick();
    const s1Prompt = ctx.prompts.find((p) => p.includes("s1: first"));
    expect(s1Prompt).toBeDefined();
    expect(s1Prompt).toContain("Approach file: .conductor/approach.md");
    const planDoc = mustExist(ctx.prompts[0], "ctx.prompts[0]");
    expect(planDoc).toContain("__approach");
  });

  test("the MCP tool forwards requireApproach", async () => {
    const ctx = setup();
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_plan_create",
        arguments: {
          sessionId: ctx.session.id,
          title: "p",
          goal: "g",
          steps: STEPS,
          requireApproach: true,
        },
      },
    });
    const result = toolResultOf(response?.result);
    expect(result.isError).toBe(false);
    const plan = jsonRecord(mustExist(result.content[0], "result.content[0]").text);
    expect(mustExist(getPlanSteps(ctx.db, textIn(plan, "id"))[0], "approach step").key).toBe("__approach");
  });
});
