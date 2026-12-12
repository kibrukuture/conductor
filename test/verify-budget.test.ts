import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const stepStateSchema = z.object({
  id: z.string(),
  status: z.string(),
  attempt_count: z.number(),
  verify_next_at: z.number().nullable(),
  transient_started_at: z.number().nullable(),
});

type StepState = z.infer<typeof stepStateSchema>;

function verifyingStep(
  ctx: ReturnType<typeof makeCtx>,
  acceptance: { kind: "command"; command: string; timeoutMs?: number },
  attemptCount = 0,
): string {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "budget",
    goal: "budget",
    steps: [{ key: "s", title: "S", description: "d", acceptance: [acceptance] }],
  });
  const step = mustExist(
    checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ? AND key = 's'").get(plan.id)),
    "step",
  );
  ctx.db.query("UPDATE steps SET status = 'verifying', attempt_count = ? WHERE id = ?").run(attemptCount, step.id);
  return step.id;
}

function stepState(ctx: ReturnType<typeof makeCtx>, stepId: string): StepState {
  return mustExist(checkedRow(stepStateSchema, ctx.db.query("SELECT * FROM steps WHERE id = ?").get(stepId)), "step");
}

function auditCount(ctx: ReturnType<typeof makeCtx>, action: string, stepId: string): number {
  return mustExist(
    checkedRow(
      countRowSchema,
      ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ? AND entity_id = ?").get(action, stepId),
    ),
    "count",
  ).n;
}

describe("the verification failure budget", () => {
  test("a transient failure survives more than three attempts without charging the agent", async () => {
    const ctx = makeCtx({ attach: true });
    const stepId = verifyingStep(ctx, { kind: "command", command: "sleep 5", timeoutMs: 100 });
    await ctx.conductor.verifyPendingSteps();
    let step = stepState(ctx, stepId);
    expect(step.status).toBe("verifying");
    expect(step.attempt_count).toBe(0);
    expect(step.transient_started_at).toBe(ctx.clock.now());
    expect(step.verify_next_at).not.toBeNull();
    expect(step.verify_next_at).toBeGreaterThan(ctx.clock.now());
    // A tick before the retry time does not re-verify.
    expect(await ctx.conductor.verifyPendingSteps()).toBe(0);
    for (let cycle = 0; cycle < 4; cycle++) {
      ctx.clock.set(mustExist(step.verify_next_at, "verify_next_at"));
      await ctx.conductor.verifyPendingSteps();
      step = stepState(ctx, stepId);
      expect(step.status).toBe("verifying");
      expect(step.attempt_count).toBe(0);
    }
    expect(auditCount(ctx, "step.verify_retried", stepId)).toBeGreaterThanOrEqual(5);
  });

  test("the transient budget ends with the agent, carrying the evidence, never in a block", async () => {
    const ctx = makeCtx({ attach: true });
    const stepId = verifyingStep(ctx, { kind: "command", command: "sleep 5", timeoutMs: 100 });
    await ctx.conductor.verifyPendingSteps();
    const step = stepState(ctx, stepId);
    ctx.clock.set(mustExist(step.transient_started_at, "transient_started_at") + 31 * 60_000);
    await ctx.conductor.verifyPendingSteps();
    expect(stepState(ctx, stepId).status).toBe("repairing");
    // The next attempt gets a fresh waiting time.
    expect(stepState(ctx, stepId).transient_started_at).toBeNull();
    expect(auditCount(ctx, "step.verify_budget_exhausted", stepId)).toBe(1);
    const audit = mustExist(
      checkedRow(
        z.object({ after_json: z.string() }),
        ctx.db
          .query("SELECT after_json FROM audit_log WHERE action = 'step.verify_budget_exhausted' AND entity_id = ?")
          .get(stepId),
      ),
      "audit",
    );
    expect(audit.after_json).toContain("timed out");
  });

  test("a deterministic failure still gets its agent attempts and then blocks", async () => {
    const ctx = makeCtx({ attach: true });
    const stepId = verifyingStep(ctx, { kind: "command", command: "exit 1" }, 1);
    await ctx.conductor.verifyPendingSteps();
    expect(stepState(ctx, stepId).status).toBe("repairing");
    ctx.db.query("UPDATE steps SET status = 'verifying', attempt_count = 3 WHERE id = ?").run(stepId);
    await ctx.conductor.verifyPendingSteps();
    expect(stepState(ctx, stepId).status).toBe("blocked");
    expect(auditCount(ctx, "step.verify_retried", stepId)).toBe(0);
    expect(auditCount(ctx, "step.verify_budget_exhausted", stepId)).toBe(0);
  });
});
