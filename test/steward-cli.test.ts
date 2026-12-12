import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { runCli } from "#src/app/cli/run.ts";
import { stewardStatus } from "#src/capabilities/steward/application/status.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { checkedJson, checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx, type TestCtx } from "#test/conductor-fixture.ts";

const STEP = {
  key: "s1",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function statusCtx(): TestCtx {
  return makeCtx({
    attach: true,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy },
    },
  });
}

function createPlan(ctx: TestCtx, title: string, status = "draft") {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
  if (status !== "draft") ctx.db.query("UPDATE plans SET status = ? WHERE id = ?").run(status, plan.id);
  return plan;
}

async function cli(ctx: TestCtx, args: string[]): Promise<{ code: number; text: string; errors: string }> {
  const output: string[] = [];
  const errors: string[] = [];
  const code = await runCli(args, {
    conductor: ctx.conductor,
    config: ctx.conductor.config,
    db: ctx.db,
    out: (text) => output.push(text),
    err: (text) => errors.push(text),
  });
  return { code, text: output.join("\n"), errors: errors.join("\n") };
}

function addDecision(ctx: TestCtx, id: string, action: string, at: number): void {
  ctx.db
    .query(
      `INSERT INTO steward_decisions (id, workspace_id, observed_plan_id, observed_status,
         observed_finish, chosen_plan_id, action, reason, fencing_token, idempotency_key, created_at)
       VALUES (?, ?, NULL, NULL, NULL, NULL, ?, 'because', 1, ?, ?)`,
    )
    .run(id, ctx.workspaceId, action, id, at);
}

function paused(ctx: TestCtx): number {
  return (
    checkedRow(
      z.object({ paused: z.number() }),
      ctx.db.query("SELECT paused FROM steward_state WHERE workspace_id = ?").get(ctx.workspaceId),
    )?.paused ?? -1
  );
}

describe("the Steward command", () => {
  test("status prints the shared row", async () => {
    const ctx = statusCtx();
    createPlan(ctx, "active", "active");
    createPlan(ctx, "next");
    const result = await cli(ctx, ["steward", "status"]);
    expect(result.code).toBe(0);
    const row = checkedJson(
      z.object({ state: z.string(), activeTitle: z.string(), nextPlanId: z.string().nullable() }),
      result.text,
      { state: "", activeTitle: "", nextPlanId: "" },
    );
    expect(row.state).toBe("driving");
    expect(row.activeTitle).toBe("active");
    // No next plan is chosen while one is active.
    expect(row.nextPlanId).toBeNull();
  });

  test("run calls the loop once and prints the decision", async () => {
    const ctx = statusCtx();
    const draft = createPlan(ctx, "next");
    const result = await cli(ctx, ["steward", "run"]);
    expect(result.code).toBe(0);
    const output = checkedJson(
      z.object({ advanced: z.number(), decision: z.object({ action: z.string() }) }),
      result.text,
      {
        advanced: 0,
        decision: { action: "" },
      },
    );
    expect(output.advanced).toBe(1);
    expect(output.decision.action).toBe("handoff");
    expect(
      checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM plans WHERE id = ?").get(draft.id))
        ?.status,
    ).toBe("active");
  });

  test("pause is idempotent and resume clears it", async () => {
    const ctx = statusCtx();
    expect((await cli(ctx, ["steward", "pause"])).code).toBe(0);
    expect(paused(ctx)).toBe(1);
    expect((await cli(ctx, ["steward", "pause"])).code).toBe(0);
    expect(paused(ctx)).toBe(1);
    expect((await cli(ctx, ["steward", "resume"])).code).toBe(0);
    expect(paused(ctx)).toBe(0);
  });

  test("history prints the newest decision first", async () => {
    const ctx = statusCtx();
    const now = ctx.clock.now();
    addDecision(ctx, "d-old", "waiting", now - 100);
    addDecision(ctx, "d-middle", "pool_empty", now - 50);
    addDecision(ctx, "d-new", "handoff", now);
    const result = await cli(ctx, ["steward", "history"]);
    expect(result.code).toBe(0);
    const rows = checkedJson(z.array(z.object({ action: z.string() })), result.text, []);
    expect(rows.map((row) => row.action)).toEqual(["handoff", "pool_empty", "waiting"]);
  });

  test("defer and undefer move the plan in and out of the pool", async () => {
    const ctx = statusCtx();
    const plan = createPlan(ctx, "defer");
    const deferred = await cli(ctx, ["steward", "defer", plan.id, "--reason", "later"]);
    expect(deferred.code).toBe(0);
    expect(
      checkedRow(
        z.object({ reason: z.string() }),
        ctx.db.query("SELECT reason FROM steward_deferrals WHERE plan_id = ?").get(plan.id),
      )?.reason,
    ).toBe("later");
    expect(stewardStatus(ctx.db, ctx.workspaceId, ctx.clock.now())?.nextPlanId).toBeNull();

    const undeferred = await cli(ctx, ["steward", "undefer", plan.id]);
    expect(undeferred.code).toBe(0);
    expect(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM steward_deferrals WHERE plan_id = ?").get(plan.id),
      )?.n,
    ).toBe(0);
  });

  test("an unknown subcommand exits 1", async () => {
    const ctx = statusCtx();
    const result = await cli(ctx, ["steward", "nope"]);
    expect(result.code).toBe(1);
    expect(result.errors).toContain("unknown steward subcommand");
  });
});
