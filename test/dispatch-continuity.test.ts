import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

interface Pair {
  readonly first: StepRow;
  readonly second: StepRow;
}

function stepsOf(ctx: ReturnType<typeof makeCtx>, planId: string): Pair {
  const steps = getPlanSteps(ctx.db, planId);
  const first = steps.find((step) => step.key === "build");
  const second = steps.find((step) => step.key === "ship");
  if (!first || !second) throw new Error("pair missing");
  return { first, second };
}

function activePair(ctx: ReturnType<typeof makeCtx>): { pair: Pair } {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "queue",
    goal: "prove dispatch does not strand",
    steps: [
      { key: "build", title: "Build", description: "first", acceptance: [{ kind: "command", command: "true" }] },
      {
        key: "ship",
        title: "Ship",
        description: "second",
        dependsOn: ["build"],
        acceptance: [{ kind: "command", command: "true" }],
      },
    ],
  });
  ctx.conductor.submitPlan(plan.id);
  return { pair: stepsOf(ctx, plan.id) };
}

function drain(ctx: ReturnType<typeof makeCtx>): void {
  ctx.db.query("UPDATE runs SET status = 'cancelled'").run();
}

describe("dispatch derives readiness", () => {
  test("a dependency finished outside completion still releases its dependent", async () => {
    const ctx = makeCtx({ attach: true });
    const { pair } = activePair(ctx);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(pair.first.id);
    ctx.db
      .query("UPDATE steps SET status = 'blocked', stale_reason = 'dependency_stale' WHERE id = ?")
      .run(pair.second.id);

    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);

    const runs = checkedRows(z.object({ step_id: z.string() }), ctx.db.query("SELECT step_id FROM runs").all());
    expect(runs).toHaveLength(1);
    expect(runs[0]?.step_id).toBe(pair.second.id);
    drain(ctx);
    expect(listRuns(ctx.db).length).toBe(1);
    const second = checkedRows(
      z.object({ status: z.string() }),
      ctx.db.query("SELECT status FROM steps WHERE id = ?").all(pair.second.id),
    );
    expect(second[0]?.status).not.toBe("blocked");
  });

  test("a pending dependent is promoted before selection", async () => {
    const ctx = makeCtx({ attach: true });
    const { pair } = activePair(ctx);
    ctx.db.query("UPDATE steps SET status = 'done' WHERE id = ?").run(pair.first.id);

    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);

    const runs = checkedRows(z.object({ step_id: z.string() }), ctx.db.query("SELECT step_id FROM runs").all());
    expect(runs[0]?.step_id).toBe(pair.second.id);
    drain(ctx);
  });

  test("a stale dependency is not dispatched over", async () => {
    const ctx = makeCtx({ attach: true });
    const { pair } = activePair(ctx);
    ctx.db.query("UPDATE steps SET status = 'stale' WHERE id = ?").run(pair.first.id);
    ctx.db
      .query("UPDATE steps SET status = 'blocked', stale_reason = 'dependency_stale' WHERE id = ?")
      .run(pair.second.id);

    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    expect(listRuns(ctx.db)).toHaveLength(0);
  });
});
