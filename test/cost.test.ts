import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimatedCost, modelCost, readUsage } from "#src/capabilities/models/index.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const PRICES = { "pricey/model": { inputPerMTok: 3, outputPerMTok: 15 } };

describe("cost math", () => {
  test("reads both usage shapes", () => {
    expect(readUsage({ input: 10, output: 5 })).toEqual({ input: 10, output: 5 });
    expect(readUsage({ inputTokens: 7, outputTokens: 3 })).toEqual({ input: 7, output: 3 });
    expect(readUsage(null)).toEqual({ input: 0, output: 0 });
  });

  test("prices per million tokens", () => {
    expect(modelCost("pricey/model", { input: 1_000_000, output: 1_000_000 }, PRICES)).toBe(18);
    expect(modelCost("pricey/model", { inputTokens: 500_000, outputTokens: 0 }, PRICES)).toBe(1.5);
  });

  test("an unknown model costs zero", () => {
    expect(modelCost("unknown", { input: 1_000_000 }, PRICES)).toBe(0);
  });

  test("estimated cost sorts a cheaper model first and unknown models last", () => {
    expect(estimatedCost("pricey/model", PRICES)).toBeLessThan(estimatedCost("unknown", PRICES));
  });
});

function setup(options: { preferCheap?: boolean } = {}) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-cost-"));
  const runtime = new FakeRuntime({ now: () => clock.now() });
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
        roles: { plan: ["frontier/model"], execute: ["pricey/model", "cheap/model"], review: [] },
        cooldownMs: 300_000,
        prices: { ...PRICES, "cheap/model": { inputPerMTok: 0.1, outputPerMTok: 0.2 } },
      },
      policy: {
        ...DEFAULT_CONFIG.policy,
        seatAllocation: false,
        graphAdmission: false,
        preferCheapExecution: options.preferCheap ?? false,
      },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "c", rootPath: root }),
    "conductor.registerWorkspace({ name:  c , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, session };
}

describe("cost accounting", () => {
  test("a finished run writes a priced ledger row and charges the day budget", async () => {
    const ctx = setup();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [], model: "pricey/model" }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { usage: { input: 1_000_000, output: 1_000_000 } } }]);
    await ctx.conductor.tick();
    await ctx.conductor.tick();

    const ledger = rowsOf<{
      tokens: number;
      cost: number;
    }>(ctx.db.query("SELECT * FROM budget_ledger").all());
    expect(ledger.length).toBe(1);
    expect(mustExist(ledger[0], "ledger[0]").tokens).toBe(2_000_000);
    expect(mustExist(ledger[0], "ledger[0]").cost).toBe(18);
    const budget = mustExistRow(
      rowOf<{ used_tokens: number }>(ctx.db.query("SELECT used_tokens FROM budgets LIMIT 1").get()),
      "row",
    );
    expect(budget.used_tokens).toBeGreaterThanOrEqual(2_000_000);
  });

  test("a run without usage writes no ledger row", async () => {
    const ctx = setup();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [], model: "pricey/model" }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    await ctx.conductor.tick();
    expect(
      mustExistRow(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM budget_ledger").get()), "row").n,
    ).toBe(0);
  });
});

describe("price-aware routing", () => {
  test("preferCheapExecution picks the cheapest execute model", async () => {
    const ctx = setup({ preferCheap: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    expect(ctx.runtime.modelSwitches.map((s) => s.model)).toEqual(["cheap/model"]);
  });

  test("without the policy the catalog order wins", async () => {
    const ctx = setup();
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    expect(ctx.runtime.modelSwitches.map((s) => s.model)).toEqual(["pricey/model"]);
  });

  test("plan stays on the frontier model even when execute is cheap-preferring", async () => {
    const ctx = setup({ preferCheap: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "research", title: "research it", description: "d", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    expect(ctx.runtime.modelSwitches.map((s) => s.model)).toEqual(["frontier/model"]);
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").model).toBe(
      "frontier/model",
    );
  });
});
