import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { blockStep } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

function setup(options: { enabled: boolean; fixWhen?: string }) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-escalate-"));
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_session, prompt) => {
      prompts.push(prompt);
      // The fake agent only finds the fix when told to work a certain way.
      if (options.fixWhen && prompt.includes(options.fixWhen)) writeFileSync(join(root, "never.txt"), "x");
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
      models: {
        roles: { plan: ["frontier-model"], execute: ["exec-model"], review: [] },
        cooldownMs: 300_000,
        prices: {},
      },
      policy: {
        ...DEFAULT_CONFIG.policy,
        escalation: { enabled: options.enabled, extraAttempts: 1, role: "plan" },
      },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "e", rootPath: root }),
    "conductor.registerWorkspace({ name:  e , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "doomed",
    goal: "g",
    steps: [
      {
        key: "s1",
        title: "never satisfies",
        description: "d",
        acceptance: [{ kind: "file", path: "never.txt", contains: "x" }],
        maxAttempts: 1,
      },
    ],
  });
  conductor.submitPlan(plan.id);
  return { db, clock, runtime, conductor, plan, prompts };
}

async function runUntilBlocked(ctx: ReturnType<typeof setup>): Promise<void> {
  for (let i = 0; i < 15; i++) {
    const status = mustExist(getPlan(ctx.db, ctx.plan.id), "getPlan(ctx.db, ctx.plan.id)").status;
    if (status === "blocked") return;
    await ctx.conductor.tick();
  }
  throw new Error("plan never blocked");
}

function levelsOf(ctx: ReturnType<typeof setup>): string[] {
  return checkedRows(
    z.object({ level: z.string() }),
    ctx.db
      .query(
        "SELECT json_extract(after_json, '$.level') AS level FROM audit_log WHERE action = 'step.escalated' ORDER BY id",
      )
      .all(),
  ).map((row) => row.level);
}

describe("a stuck step climbs the repair levels and is never left blocked", () => {
  test("a fix that needs research is found once the step reaches the research level", async () => {
    const ctx = setup({ enabled: true, fixWhen: "research it deeply" });
    for (let i = 0; i < 40; i++) {
      if (getPlanSteps(ctx.db, ctx.plan.id)[0]?.status === "done") break;
      await ctx.conductor.tick();
    }
    expect(mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "step").status).toBe("done");
    expect(levelsOf(ctx)).toEqual(["research"]);
    expect(ctx.prompts.some((prompt) => prompt.includes("## How to approach this attempt"))).toBe(true);
  });

  test("a step that never passes keeps climbing in order, wrapping round, with the stronger model on its level", async () => {
    const ctx = setup({ enabled: true });
    for (let i = 0; i < 120 && levelsOf(ctx).length < 5; i++) await ctx.conductor.tick();
    expect(levelsOf(ctx)).toEqual(["research", "stronger_model", "new_approach", "repair", "research"]);
    expect(ctx.runtime.modelSwitches.map((s) => s.model)).toContain("frontier-model");
    expect(ctx.prompts.some((prompt) => prompt.includes("solve it a different way"))).toBe(true);
    const step = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "step");
    expect(step.status).not.toBe("done");
    expect(step.max_attempts).toBeGreaterThan(4);
  });

  test("a step the owner blocked by hand is left alone", async () => {
    const ctx = setup({ enabled: true });
    const step = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "step");
    ctx.db.query("UPDATE steps SET max_attempts = 5 WHERE id = ?").run(step.id);
    blockStep(ctx.db, step.id, ctx.clock.now(), "owner: hold this one");
    for (let i = 0; i < 5; i++) await ctx.conductor.tick();
    expect(mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "step").status).toBe("blocked");
    expect(levelsOf(ctx)).toEqual([]);
  });

  test("escalation disabled leaves the plan blocked", async () => {
    const ctx = setup({ enabled: false });
    await runUntilBlocked(ctx);
    await ctx.conductor.tick();
    const step = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]");
    expect(step.status).toBe("blocked");
    expect(step.escalated_at).toBeNull();
    expect(step.max_attempts).toBe(1);
    expect(mustExist(getPlan(ctx.db, ctx.plan.id), "getPlan(ctx.db, ctx.plan.id)").status).toBe("blocked");
  });
});
