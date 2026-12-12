import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { expectedCanary } from "#src/capabilities/compaction/index.ts";
import { runRowSchema } from "#src/capabilities/runs/domain/run.ts";
import type { RunRow } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { decoded, makeCtx, type TestCtx } from "#test/helpers.ts";

function setup(): { ctx: TestCtx; conductor: Conductor; planId: string } {
  const ctx = makeCtx({ attach: true });
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: ctx.runtime,
    ownerId: "daemon-a",
    workspaceRoot: ctx.root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy },
      compaction: { ...DEFAULT_CONFIG.compaction, enabled: true, canary: true },
    },
  });
  const plan = conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "canary on T3",
    goal: "keep the parser honest",
    steps: [{ key: "s1", title: "fix it", description: "d", acceptance: [{ kind: "command", command: "bun test" }] }],
  });
  conductor.submitPlan(plan.id);
  return { ctx, conductor, planId: plan.id };
}

function armCanary(ctx: TestCtx, planId: string): ReturnType<typeof expectedCanary> {
  const expected = expectedCanary(ctx.db, planId);
  ctx.db
    .query("UPDATE sessions SET canary_pending_at = ?, canary_expected_json = ?, force_handoff_at = NULL WHERE id = ?")
    .run(ctx.clock.now(), JSON.stringify(expected), ctx.sessionId);
  return expected;
}

function insertRun(
  ctx: TestCtx,
  options: { id: string; status: string; attempt: number; startedAt: number; endedAt?: number },
): RunRow {
  const step = mustExistRow(checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps LIMIT 1").get()), "row");
  const now = ctx.clock.now();
  ctx.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, ended_at, summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'run', ?, ?)`,
    )
    .run(
      options.id,
      step.id,
      ctx.sessionId,
      options.attempt,
      options.status,
      options.startedAt,
      options.endedAt ?? null,
      now,
      now,
    );
  return mustExistRow(checkedRow(runRowSchema, ctx.db.query("SELECT * FROM runs WHERE id = ?").get(options.id)), "row");
}

function sessionFlags(ctx: TestCtx): { force_handoff_at: number | null; canary_pending_at: number | null } {
  return mustExistRow(
    checkedRow(
      z.object({ force_handoff_at: z.number().nullable(), canary_pending_at: z.number().nullable() }),
      ctx.db.query("SELECT force_handoff_at, canary_pending_at FROM sessions WHERE id = ?").get(ctx.sessionId),
    ),
    "row",
  );
}

function audits(ctx: TestCtx, action: string): number {
  return mustExistRow(
    checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action)),
    "row",
  ).n;
}

describe("canary loop on the T3 runtime", () => {
  test("a wrong reply forces force_handoff_at instead of continuing", () => {
    const { ctx, conductor, planId } = setup();
    armCanary(ctx, planId);
    const run = insertRun(ctx, { id: "run-wrong", status: "running", attempt: 1, startedAt: ctx.clock.now() - 1000 });

    conductor.checkCanaryOutcome(
      run,
      { summary: "Goal: something else\nCurrent step: zzz\nAcceptance: npm publish\nNext: deploy" },
      ctx.clock.now(),
    );

    const flags = sessionFlags(ctx);
    expect(flags.force_handoff_at).not.toBeNull();
    expect(flags.canary_pending_at).toBeNull();
    expect(audits(ctx, "session.canary_failed")).toBe(1);
    expect(audits(ctx, "session.compaction_outcome")).toBe(1);
  });

  test("a correct reply passes and leaves force_handoff_at untouched", () => {
    const { ctx, conductor, planId } = setup();
    const expected = armCanary(ctx, planId);
    const run = insertRun(ctx, { id: "run-right", status: "running", attempt: 1, startedAt: ctx.clock.now() - 1000 });
    const reply = [
      `Goal: ${expected.goal}`,
      `Current step: ${expected.stepKey}`,
      `Acceptance: ${expected.acceptance}`,
      `Next: ${expected.nextAction}`,
    ].join("\n");

    conductor.checkCanaryOutcome(run, { summary: reply }, ctx.clock.now());

    const flags = sessionFlags(ctx);
    expect(flags.force_handoff_at).toBeNull();
    expect(flags.canary_pending_at).toBeNull();
    expect(audits(ctx, "session.canary_passed")).toBe(1);
    expect(audits(ctx, "session.canary_failed")).toBe(0);
  });

  test("the outcome records the duration comparison", () => {
    const { ctx, conductor, planId } = setup();
    const expected = armCanary(ctx, planId);
    const now = ctx.clock.now();
    // A 4s succeeded baseline, then a 1s canary run: improved must be true.
    insertRun(ctx, { id: "run-baseline", status: "succeeded", attempt: 1, startedAt: now - 5000, endedAt: now - 1000 });
    const run = insertRun(ctx, { id: "run-fast", status: "running", attempt: 2, startedAt: now - 1000 });
    const reply = [
      `Goal: ${expected.goal}`,
      `Current step: ${expected.stepKey}`,
      `Acceptance: ${expected.acceptance}`,
      `Next: ${expected.nextAction}`,
    ].join("\n");

    conductor.checkCanaryOutcome(run, { summary: reply }, now);

    const outcome = mustExistRow(
      checkedRow(
        z.object({ after_json: z.string() }),
        ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'session.compaction_outcome'").get(),
      ),
      "row",
    );
    const parsed = decoded(
      JSON.parse(outcome.after_json),
      z.object({
        canaryPassed: z.boolean(),
        runDurationMs: z.number().nullable(),
        baselineAvgMs: z.number().nullable(),
        improved: z.boolean().nullable(),
      }),
    );
    expect(parsed.canaryPassed).toBe(true);
    expect(parsed.runDurationMs).toBe(1000);
    expect(parsed.baselineAvgMs).toBe(4000);
    expect(parsed.improved).toBe(true);
  });
});
