import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getRun } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedJson, checkedRow, countRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

const ONE_STEP = {
  key: "s1",
  title: "first",
  description: "write a",
  acceptance: [{ kind: "file" as const, path: "a.txt", exists: true }],
};

const TWO_STEPS = [
  ONE_STEP,
  {
    key: "s2",
    title: "second",
    description: "write b",
    acceptance: [{ kind: "file" as const, path: "b.txt", exists: true }],
  },
];

function setup() {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  const root = mkdtempSync(join(tmpdir(), "conductor-interrupt-recovery-"));
  const runtime = new FakeRuntime({ now: () => clock.now(), onPrompt: () => {} });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({ db, clock, runtime, ownerId: "daemon-a", workspaceRoot: root });
  const workspace = mustExist(conductor.registerWorkspace({ name: "interrupt", rootPath: root }), "workspace");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, session, root };
}

type Ctx = ReturnType<typeof setup>;

function makePlan(ctx: Ctx, steps = [ONE_STEP]): string {
  return ctx.conductor.createPlan({ sessionId: ctx.session.id, title: "p", goal: "g", steps }).id;
}

function beginRun(ctx: Ctx, planId: string, runId: string, key = "s1"): { stepId: string; attempt: number } {
  const step = mustExist(
    getPlanSteps(ctx.db, planId).find((entry) => entry.key === key),
    "step",
  );
  ctx.db.query("UPDATE steps SET status = 'running', attempt_count = attempt_count + 1 WHERE id = ?").run(step.id);
  const chargedAttempt = checkedRow(
    z.object({ attempt_count: z.number() }),
    ctx.db.query("SELECT attempt_count FROM steps WHERE id = ?").get(step.id),
  );
  const last = checkedRow(
    z.object({ attempt: z.number().nullable() }),
    ctx.db.query("SELECT MAX(attempt) AS attempt FROM runs WHERE step_id = ?").get(step.id),
  );
  const attempt = Math.max(chargedAttempt?.attempt_count ?? 1, (last?.attempt ?? 0) + 1);
  ctx.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
    )
    .run(runId, step.id, ctx.session.id, attempt, NOW, NOW, NOW);
  return { stepId: step.id, attempt };
}

function interrupt(ctx: Ctx, runId: string, index: number): void {
  ctx.conductor.ingestRuntimeEvent(
    {
      source: ctx.runtime.id,
      sourceEventId: `evt-${index}`,
      type: "run_interrupted",
      payload: { sessionId: ctx.session.id, runtimeSessionId: "rt-1", idempotencyKey: runId },
      receivedAt: NOW,
    },
    NOW,
  );
}

function fail(ctx: Ctx, runId: string, index: number): void {
  ctx.conductor.ingestRuntimeEvent(
    {
      source: ctx.runtime.id,
      sourceEventId: `fail-${index}`,
      type: "run_failed",
      payload: {
        sessionId: ctx.session.id,
        runtimeSessionId: "rt-1",
        idempotencyKey: runId,
        error: "acceptance failed",
        isRetryable: true,
      },
      receivedAt: NOW,
    },
    NOW,
  );
}

function stepOf(ctx: Ctx, planId: string, key = "s1") {
  return mustExist(
    getPlanSteps(ctx.db, planId).find((entry) => entry.key === key),
    "step",
  );
}

function blockWithInterrupts(ctx: Ctx, planId: string, key: string, count: number): void {
  const step = stepOf(ctx, planId, key);
  ctx.db
    .query("UPDATE steps SET status = 'blocked', attempt_count = ?, max_attempts = 3 WHERE id = ?")
    .run(count, step.id);
  for (let index = 1; index <= count; index++) {
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, summary, started_at, ended_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'failed', 'thread interrupted', ?, ?, ?, ?)`,
      )
      .run(`${planId}-${key}-${index}`, step.id, ctx.session.id, index, NOW, NOW, NOW, NOW);
  }
  ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(planId);
}

function recoveredAudit(ctx: Ctx, planId: string): { runs: number; steps: number } | null {
  const row = checkedRow(
    z.object({ after_json: z.string().nullable() }),
    ctx.db
      .query("SELECT after_json FROM audit_log WHERE action = 'plan.interrupts_recovered' AND entity_id = ?")
      .get(planId),
  );
  return row?.after_json
    ? checkedJson(z.object({ runs: z.number(), steps: z.number() }), row.after_json, { runs: -1, steps: -1 })
    : null;
}

describe("interrupted attempts are repaired, not charged", () => {
  test("an interrupt hands the attempt back and never blocks", async () => {
    const ctx = setup();
    const planId = makePlan(ctx);
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(planId);
    const run = beginRun(ctx, planId, "run-1");
    interrupt(ctx, "run-1", 1);
    await ctx.conductor.processOutbox();

    expect(getRun(ctx.db, "run-1")?.status).toBe("cancelled");
    const step = stepOf(ctx, planId);
    expect(step.id).toBe(run.stepId);
    expect(step.status).toBe("ready");
    expect(step.attempt_count).toBe(0);
    expect(getPlan(ctx.db, planId)?.status).toBe("active");
  });

  test("three interrupts at max attempts never block the step", async () => {
    const ctx = setup();
    const planId = makePlan(ctx);
    ctx.db.query("UPDATE plans SET status = 'active', final_check_status = 'passed' WHERE id = ?").run(planId);
    ctx.db.query("UPDATE steps SET max_attempts = 3 WHERE plan_id = ?").run(planId);
    for (let index = 1; index <= 3; index++) {
      beginRun(ctx, planId, `run-${index}`);
      interrupt(ctx, `run-${index}`, index);
      await ctx.conductor.processOutbox();
      expect(stepOf(ctx, planId).status).toBe("ready");
      expect(stepOf(ctx, planId).attempt_count).toBe(0);
    }
    expect(stepOf(ctx, planId).status).not.toBe("blocked");
    expect(getPlan(ctx.db, planId)?.status).toBe("active");
  });

  test("a genuine failure still blocks at max attempts and is not recovered", async () => {
    const ctx = setup();
    const planId = makePlan(ctx);
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(planId);
    ctx.db.query("UPDATE steps SET max_attempts = 1 WHERE plan_id = ?").run(planId);
    beginRun(ctx, planId, "run-1");
    fail(ctx, "run-1", 1);
    await ctx.conductor.processOutbox();

    expect(getRun(ctx.db, "run-1")?.status).toBe("failed");
    const step = stepOf(ctx, planId);
    expect(step.status).toBe("blocked");
    expect(step.attempt_count).toBe(1);
    expect(getPlan(ctx.db, planId)?.status).toBe("blocked");
    expect(ctx.conductor.recoverInterruptedAttempts().runs).toBe(0);
    expect(stepOf(ctx, planId).status).toBe("blocked");
  });

  test("recovery is per plan, idempotent and names the plan's own runs", () => {
    const ctx = setup();
    const first = makePlan(ctx);
    const second = makePlan(ctx, TWO_STEPS);
    blockWithInterrupts(ctx, first, "s1", 2);
    blockWithInterrupts(ctx, second, "s1", 1);
    blockWithInterrupts(ctx, second, "s2", 1);
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id IN (?, ?)").run(first, second);

    const report = ctx.conductor.recoverInterruptedAttempts();
    expect(report).toEqual({ runs: 4, steps: 3, plans: 2 });

    expect(recoveredAudit(ctx, first)).toEqual({ runs: 2, steps: 1 });
    expect(recoveredAudit(ctx, second)).toEqual({ runs: 2, steps: 2 });
    for (const planId of [first, second]) {
      expect(getPlan(ctx.db, planId)?.status).toBe("active");
      for (const step of getPlanSteps(ctx.db, planId)) {
        expect(step.status).toBe("ready");
        expect(step.attempt_count).toBe(0);
      }
    }
    expect(getRun(ctx.db, `${first}-s1-1`)?.status).toBe("cancelled");
    expect(getRun(ctx.db, `${second}-s2-1`)?.status).toBe("cancelled");

    const auditsBefore = checkedRow(
      countRowSchema,
      ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.interrupts_recovered'").get(),
    )?.n;
    expect(ctx.conductor.recoverInterruptedAttempts()).toEqual({ runs: 0, steps: 0, plans: 0 });
    expect(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.interrupts_recovered'").get(),
      )?.n,
    ).toBe(auditsBefore);
  });
});
