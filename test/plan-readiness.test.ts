import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { repair } from "#src/capabilities/repairs/index.ts";
import { advancePlanReadiness, completeVerification, releaseDependentSteps } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { checkedRows } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

interface Chain {
  readonly planId: string;
  readonly first: StepRow;
  readonly second: StepRow;
}

/** A two-step chain: the second waits on the first. */
function makeChain(ctx: ReturnType<typeof makeCtx>): Chain {
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "chain",
    goal: "prove readiness",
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
  return chainOf(ctx, plan.id);
}

function chainOf(ctx: ReturnType<typeof makeCtx>, planId: string): Chain {
  const steps = getPlanSteps(ctx.db, planId);
  const first = steps.find((step) => step.key === "build");
  const second = steps.find((step) => step.key === "ship");
  if (!first || !second) throw new Error("chain steps missing");
  return { planId, first, second };
}

function setStep(
  ctx: ReturnType<typeof makeCtx>,
  stepId: string,
  status: string,
  staleReason: string | null = null,
): void {
  ctx.db.query("UPDATE steps SET status = ?, stale_reason = ? WHERE id = ?").run(status, staleReason, stepId);
}

function statusOf(ctx: ReturnType<typeof makeCtx>, stepId: string): { status: string; stale_reason: string | null } {
  const found = checkedRows(
    z.object({ status: z.string(), stale_reason: z.string().nullable() }),
    ctx.db.query("SELECT status, stale_reason FROM steps WHERE id = ?").all(stepId),
  )[0];
  if (!found) throw new Error(`step ${stepId} missing`);
  return found;
}

describe("readiness follows state", () => {
  test("a verified completion releases a dependent that was blocked on a stale dependency", () => {
    const ctx = makeCtx({ attach: true });
    const chain = makeChain(ctx);
    setStep(ctx, chain.second.id, "blocked", "dependency_stale");
    setStep(ctx, chain.first.id, "verifying");
    ctx.conductor.db.query("UPDATE steps SET attempt_count = 0 WHERE id = ?").run(chain.first.id);
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, result_commit, no_code_change, created_at, updated_at)
         VALUES ('run-bound', ?, ?, 1, 'succeeded', 'bound-commit', 0, ?, ?)`,
      )
      .run(chain.first.id, ctx.sessionId, ctx.clock.now(), ctx.clock.now());

    completeVerification(ctx.db, { stepId: chain.first.id, hasPassed: true, now: ctx.clock.now() });

    expect(statusOf(ctx, chain.second.id)).toEqual({ status: "ready", stale_reason: null });
    const audits = checkedRows(
      z.object({ action: z.string() }),
      ctx.db.query("SELECT action FROM audit_log WHERE action = 'step.dependent_released'").all(),
    );
    expect(audits).toHaveLength(1);
  });

  test("a manual completion releases the same way", () => {
    const ctx = makeCtx({ attach: true });
    const chain = makeChain(ctx);
    setStep(ctx, chain.second.id, "blocked", "dependency_stale");
    setStep(ctx, chain.first.id, "ready");

    repair(
      { db: ctx.db, now: ctx.clock.now() },
      { entity: "step", entityId: chain.first.id, action: "complete", actor: "test", reason: "manual" },
    );

    expect(statusOf(ctx, chain.first.id).status).toBe("done");
    expect(statusOf(ctx, chain.second.id)).toEqual({ status: "ready", stale_reason: null });
  });

  test("a stale dependency still holds its dependent", () => {
    const ctx = makeCtx({ attach: true });
    const chain = makeChain(ctx);
    setStep(ctx, chain.first.id, "stale");
    setStep(ctx, chain.second.id, "blocked", "dependency_stale");

    expect(releaseDependentSteps(ctx.db, chain.planId, ctx.clock.now())).toBe(0);
    expect(statusOf(ctx, chain.second.id)).toEqual({ status: "blocked", stale_reason: "dependency_stale" });
  });

  test("a stale upstream holds every dependent, even through a done middle step", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "taint",
      goal: "prove upstream staleness propagates",
      steps: [
        { key: "root", title: "Root", description: "first", acceptance: [{ kind: "command", command: "true" }] },
        {
          key: "middle",
          title: "Middle",
          description: "second",
          dependsOn: ["root"],
          acceptance: [{ kind: "command", command: "true" }],
        },
        {
          key: "leaf",
          title: "Leaf",
          description: "third",
          dependsOn: ["middle"],
          acceptance: [{ kind: "command", command: "true" }],
        },
      ],
    });
    const steps = getPlanSteps(ctx.db, plan.id);
    const root = steps.find((step) => step.key === "root");
    const middle = steps.find((step) => step.key === "middle");
    const leaf = steps.find((step) => step.key === "leaf");
    if (!root || !middle || !leaf) throw new Error("chain missing");
    setStep(ctx, root.id, "stale");
    setStep(ctx, middle.id, "done");
    setStep(ctx, leaf.id, "blocked", "dependency_stale");

    expect(releaseDependentSteps(ctx.db, plan.id, ctx.clock.now())).toBe(0);
    expect(statusOf(ctx, leaf.id)).toEqual({ status: "blocked", stale_reason: "dependency_stale" });
  });

  test("unrelated drift does not hold a healthy chain", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "drift",
      goal: "prove readiness survives unrelated drift",
      steps: [
        { key: "build", title: "Build", description: "first", acceptance: [{ kind: "command", command: "true" }] },
        {
          key: "ship",
          title: "Ship",
          description: "second",
          dependsOn: ["build"],
          acceptance: [{ kind: "command", command: "true" }],
        },
        { key: "notes", title: "Notes", description: "unrelated", acceptance: [{ kind: "command", command: "true" }] },
      ],
    });
    const chain = chainOf(ctx, plan.id);
    const notes = getPlanSteps(ctx.db, plan.id).find((step) => step.key === "notes");
    if (!notes) throw new Error("notes step missing");
    setStep(ctx, chain.first.id, "done");
    setStep(ctx, chain.second.id, "blocked", "dependency_stale");
    setStep(ctx, notes.id, "stale");

    expect(releaseDependentSteps(ctx.db, chain.planId, ctx.clock.now())).toBe(1);
    expect(statusOf(ctx, chain.second.id)).toEqual({ status: "ready", stale_reason: null });
  });

  test("advancing readiness is idempotent", () => {
    const ctx = makeCtx({ attach: true });
    const chain = makeChain(ctx);
    setStep(ctx, chain.second.id, "blocked", "dependency_stale");
    setStep(ctx, chain.first.id, "done");

    const first = advancePlanReadiness(ctx.db, chain.planId, ctx.clock.now());
    expect(first.released).toBe(1);
    const second = advancePlanReadiness(ctx.db, chain.planId, ctx.clock.now());
    expect(second.released).toBe(0);
    expect(statusOf(ctx, chain.second.id).status).toBe("ready");
  });
});
