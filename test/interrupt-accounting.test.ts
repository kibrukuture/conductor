import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { normalizeRuntimeType } from "#src/capabilities/events/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getRun } from "#src/capabilities/runs/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { pollT3 } from "#src/runtime/runtime/t3-poll.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;

function setup() {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  const root = mkdtempSync(join(tmpdir(), "conductor-interrupt-"));
  const runtime = new FakeRuntime({ now: () => clock.now(), onPrompt: () => {} });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({ db, clock, runtime, ownerId: "daemon-a", workspaceRoot: root });
  const workspace = mustExist(conductor.registerWorkspace({ name: "interrupt", rootPath: root }), "workspace");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, session, root };
}

const ONE_STEP = [
  {
    key: "s1",
    title: "first",
    description: "write a",
    acceptance: [{ kind: "file" as const, path: "a.txt", exists: true }],
  },
];

function startPlan(ctx: ReturnType<typeof setup>, steps = ONE_STEP) {
  const plan = ctx.conductor.createPlan({ sessionId: ctx.session.id, title: "p", goal: "g", steps });
  ctx.conductor.submitPlan(plan.id);
  return plan;
}

/** A running attempt, exactly as dispatch leaves it: attempt already charged. */
function beginRun(ctx: ReturnType<typeof setup>, planId: string, runId: string): { stepId: string; attempt: number } {
  const step = mustExist(getPlanSteps(ctx.db, planId)[0], "step");
  ctx.db.query("UPDATE steps SET status = 'running', attempt_count = attempt_count + 1 WHERE id = ?").run(step.id);
  const chargedAttempts =
    checkedRow(
      z.object({ attempt_count: z.number() }),
      ctx.db.query("SELECT attempt_count FROM steps WHERE id = ?").get(step.id),
    )?.attempt_count ?? 1;
  const last = checkedRow(
    z.object({ attempt: z.number().nullable() }),
    ctx.db.query("SELECT MAX(attempt) AS attempt FROM runs WHERE step_id = ?").get(step.id),
  );
  const attempt = Math.max(chargedAttempts, (last?.attempt ?? 0) + 1);
  ctx.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
    )
    .run(runId, step.id, ctx.session.id, attempt, NOW, NOW, NOW);
  return { stepId: step.id, attempt };
}

function stepOf(ctx: ReturnType<typeof setup>, planId: string) {
  return mustExist(getPlanSteps(ctx.db, planId)[0], "step");
}

describe("an interrupted turn is not a failed attempt", () => {
  test("the runtime vocabulary maps interrupt and cancel before failure", () => {
    expect(normalizeRuntimeType("run_interrupted")).toBe("run_interrupted");
    expect(normalizeRuntimeType("turn_cancelled")).toBe("run_interrupted");
    expect(normalizeRuntimeType("run_failed")).toBe("run_failed");
  });

  test("the T3 poll emits run_interrupted for an interrupted thread", async () => {
    const events = await pollT3(
      {
        id: "t3",
        client: {
          callTool: () => Promise.resolve({ thread: { status: "interrupted", latestRunId: "run-1", updatedAt: "2" } }),
        },
        pending: new Map(),
        now: () => NOW,
        nextCounter: () => 1,
      },
      [{ sessionId: "thread-1", runId: "run-1" }],
    );
    expect(events.length).toBe(1);
    expect(events[0]?.type).toBe("run_interrupted");
    expect(events[0]?.payload["reason"]).toBe("thread interrupted");
  });

  test("the handler cancels the run, hands the attempt back and leaves the plan active", async () => {
    const ctx = setup();
    const plan = startPlan(ctx);
    const run = beginRun(ctx, plan.id, "run-1");
    const ingested = ctx.conductor.ingestRuntimeEvent(
      {
        source: ctx.runtime.id,
        sourceEventId: "evt-1",
        type: "run_interrupted",
        payload: { sessionId: ctx.session.id, runtimeSessionId: "rt-1", idempotencyKey: "run-1" },
        receivedAt: NOW,
      },
      NOW,
    );
    expect(ingested).toBe(true);
    await ctx.conductor.processOutbox();

    expect(getRun(ctx.db, "run-1")?.status).toBe("cancelled");
    const step = stepOf(ctx, plan.id);
    expect(step.id).toBe(run.stepId);
    expect(step.status).toBe("ready");
    expect(step.attempt_count).toBe(0);
    expect(getPlan(ctx.db, plan.id)?.status).toBe("active");
  });

  test("three interrupts at max attempts never block the step", async () => {
    const ctx = setup();
    const plan = startPlan(ctx);
    ctx.db.query("UPDATE steps SET max_attempts = 3 WHERE plan_id = ?").run(plan.id);
    for (let i = 1; i <= 3; i++) {
      beginRun(ctx, plan.id, `run-${i}`);
      ctx.conductor.ingestRuntimeEvent(
        {
          source: ctx.runtime.id,
          sourceEventId: `evt-${i}`,
          type: "run_interrupted",
          payload: { sessionId: ctx.session.id, runtimeSessionId: "rt-1", idempotencyKey: `run-${i}` },
          receivedAt: NOW,
        },
        NOW,
      );
      await ctx.conductor.processOutbox();
      const step = stepOf(ctx, plan.id);
      expect(step.status).toBe("ready");
      expect(step.attempt_count).toBe(0);
    }
    expect(stepOf(ctx, plan.id).status).not.toBe("blocked");
    expect(getPlan(ctx.db, plan.id)?.status).toBe("active");
  });

  test("a recorded interrupt is repaired: runs cancelled, attempt restored, plan released and audited", () => {
    const ctx = setup();
    const plan = startPlan(ctx);
    const stepId = stepOf(ctx, plan.id).id;
    ctx.db.query("UPDATE steps SET status = 'blocked', attempt_count = 3 WHERE id = ?").run(stepId);
    for (let i = 1; i <= 3; i++) {
      ctx.db
        .query(
          `INSERT INTO runs (id, step_id, session_id, attempt, status, summary, started_at, ended_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'failed', 'thread interrupted', ?, ?, ?, ?)`,
        )
        .run(`old-${i}`, stepId, ctx.session.id, i, NOW, NOW, NOW, NOW);
    }
    ctx.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(plan.id);

    const report = ctx.conductor.recoverInterruptedAttempts();
    expect(report.runs).toBe(3);
    expect(report.steps).toBe(1);
    expect(report.plans).toBe(1);

    const step = stepOf(ctx, plan.id);
    expect(step.status).toBe("ready");
    expect(step.attempt_count).toBe(0);
    expect(getPlan(ctx.db, plan.id)?.status).toBe("active");
    for (let i = 1; i <= 3; i++) expect(getRun(ctx.db, `old-${i}`)?.status).toBe("cancelled");
    const audited = checkedRow(
      countRowSchema,
      ctx.db
        .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.interrupts_recovered' AND entity_id = ?")
        .get(plan.id),
    )?.n;
    expect(audited).toBe(1);

    // Idempotent: nothing left to repair, no duplicate audit row.
    expect(ctx.conductor.recoverInterruptedAttempts().runs).toBe(0);
    expect(
      checkedRow(
        countRowSchema,
        ctx.db
          .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.interrupts_recovered' AND entity_id = ?")
          .get(plan.id),
      )?.n,
    ).toBe(1);
  });
});
