import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease, getActiveLease, heartbeatLease, releaseLease } from "#src/capabilities/leases/index.ts";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { countRunningRunsForWorkspace, listRuns } from "#src/capabilities/runs/index.ts";
import { claimOutbox, listTasks, recoverOutbox } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { makeCtx, type TestCtx, THREE_STEPS } from "#test/helpers.ts";

async function approvedPlan(
  ctx: TestCtx,
  steps: StepInput[] = [{ key: "s1", title: "one", description: "d", acceptance: [] }],
) {
  const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "bench", goal: "g", steps });
  const submitted = ctx.conductor.submitPlan(plan.id);
  await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "bench");
  return plan;
}

describe("bench: plans and runs", () => {
  test("01 a new plan is a draft and its first step is ready", async () => {
    await Promise.resolve();
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "p", goal: "g", steps: THREE_STEPS });
    expect(plan.status).toBe("draft");
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("ready");
  });

  test("02 dependencies gate the next step", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await approvedPlan(ctx, THREE_STEPS);
    const steps = getPlanSteps(ctx.db, plan.id);
    expect(
      mustExist(
        steps.find((s) => s.key === "s2"),
        "steps.find((s) => s.key ===  s2 )",
      ).status,
    ).toBe("pending");
  });

  test("03 a cycle is rejected", () => {
    const ctx = makeCtx({ attach: true });
    expect(() =>
      ctx.conductor.createPlan({
        sessionId: ctx.sessionId,
        title: "p",
        goal: "g",
        steps: [
          { key: "a", title: "a", description: "d", dependsOn: ["b"] },
          { key: "b", title: "b", description: "d", dependsOn: ["a"] },
        ],
      }),
    ).toThrow(/cycle/);
  });

  test("04 an unknown dependency is rejected", () => {
    const ctx = makeCtx({ attach: true });
    expect(() =>
      ctx.conductor.createPlan({
        sessionId: ctx.sessionId,
        title: "p",
        goal: "g",
        steps: [{ key: "a", title: "a", description: "d", dependsOn: ["ghost"] }],
      }),
    ).toThrow(/unknown dependency/);
  });

  test("05 a plan is done only when every step is done", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await approvedPlan(ctx);
    for (let i = 0; i < 6; i++) await ctx.conductor.tick();
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
    expect(getPlanSteps(ctx.db, plan.id).every((s) => s.status === "done")).toBe(true);
  });

  test("06 a blocked step blocks the plan", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await approvedPlan(ctx, [
      {
        key: "s1",
        title: "never",
        description: "d",
        acceptance: [{ kind: "file", path: "nope.txt", contains: "x" }],
        maxAttempts: 1,
      },
    ]);
    for (let i = 0; i < 5; i++) await ctx.conductor.tick();
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("blocked");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("blocked");
  });

  test("07 cancelling a plan cancels its open steps", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await approvedPlan(ctx);
    ctx.conductor.cancelPlan(plan.id, "bench");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("cancelled");
    expect(getPlanSteps(ctx.db, plan.id).every((s) => ["done", "cancelled"].includes(s.status))).toBe(true);
  });

  test("08 a pending final gate keeps the plan active", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
      finalCheck: [{ kind: "command", command: "true" }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "bench");
    await ctx.conductor.tick();
    await ctx.conductor.tick();
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").final_check_status).toBe("pending");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("active");
    await ctx.conductor.tick();
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
  });

  test("09 a dispatch creates one running run", async () => {
    const ctx = makeCtx({ attach: true });
    await approvedPlan(ctx);
    await ctx.conductor.tick();
    const runs = listRuns(ctx.db);
    expect(runs.length).toBe(1);
    expect(mustExist(runs[0], "runs[0]").status).toBe("running");
  });

  test("10 a completed turn moves the step to verifying and a pass to done", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await approvedPlan(ctx);
    await ctx.conductor.tick();
    await ctx.conductor.tick();
    expect(mustExist(listRuns(ctx.db)[0], "listRuns(ctx.db)[0]").status).toBe("succeeded");
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("done");
  });

  test("11 a failed verification repairs while attempts remain", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = await approvedPlan(ctx, [
      {
        key: "s1",
        title: "one",
        description: "d",
        acceptance: [{ kind: "file", path: "missing.txt", contains: "x" }],
        maxAttempts: 3,
      },
    ]);
    await ctx.conductor.tick();
    await ctx.conductor.tick();
    // The repair is dispatched in the same tick, so the attempt count is the proof.
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    expect(step.attempt_count).toBe(2);
    expect(["repairing", "running"]).toContain(step.status);
  });

  test("12 a crash leaves the run uncertain, never succeeded", async () => {
    const ctx = makeCtx({ attach: true });
    await approvedPlan(ctx);
    await ctx.conductor.tick();
    await ctx.conductor.recover();
    expect(mustExist(listRuns(ctx.db)[0], "listRuns(ctx.db)[0]").status).toBe("uncertain");
  });
});

describe("bench: dedupe and outbox", () => {
  const event = {
    source: "linear",
    sourceEventId: "issue:1:t",
    type: "integration_task_created" as const,
    payload: { task: { source: "linear", sourceId: "1", title: "t", dedupeKey: "linear:issue:1:t" }, raw: {} },
    receivedAt: 1,
  };

  test("13 a duplicate event inserts once", () => {
    const ctx = makeCtx();
    expect(ctx.conductor.ingestIntegrationEvent(event)).toBe(true);
    expect(ctx.conductor.ingestIntegrationEvent(event)).toBe(false);
    expect(mustExistRow(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM events").get()), "row").n).toBe(1);
  });

  test("14 a duplicate event creates one task", async () => {
    const ctx = makeCtx();
    ctx.conductor.ingestIntegrationEvent(event);
    ctx.conductor.ingestIntegrationEvent(event);
    await ctx.conductor.processOutbox();
    await ctx.conductor.processOutbox();
    expect(listTasks(ctx.db).length).toBe(1);
  });

  test("15 an outbox row is deduplicated by key", async () => {
    await Promise.resolve();
    const ctx = makeCtx();
    ctx.conductor.ingestIntegrationEvent(event);
    expect(mustExistRow(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM outbox").get()), "row").n).toBe(1);
  });

  test("16 replaying a processed event changes nothing", async () => {
    const ctx = makeCtx();
    ctx.conductor.ingestIntegrationEvent(event);
    await ctx.conductor.processOutbox();
    const before = JSON.stringify(listTasks(ctx.db));
    ctx.conductor.ingestIntegrationEvent(event);
    await ctx.conductor.processOutbox();
    expect(JSON.stringify(listTasks(ctx.db))).toBe(before);
  });

  test("17 a stale outbox lock is recovered", async () => {
    await Promise.resolve();
    const ctx = makeCtx();
    ctx.conductor.ingestIntegrationEvent(event);
    expect(claimOutbox(ctx.db, { now: ctx.clock.now(), lockMs: 1000 })).not.toBeNull();
    expect(recoverOutbox(ctx.db, ctx.clock.now() + 2000)).toBe(1);
  });

  test("18 a failed outbox item is retried with attempts recorded", async () => {
    const ctx = makeCtx();
    ctx.conductor.ingestIntegrationEvent(event);
    const row = mustExist(
      claimOutbox(ctx.db, { now: ctx.clock.now(), lockMs: 1000 }),
      "claimOutbox(ctx.db, { now: ctx.clock.now(), lockMs",
    );
    const { retryOutbox } = await import("#src/engine/domain.ts");
    expect(
      retryOutbox(ctx.db, {
        id: row.id,
        error: "boom",
        availableAt: ctx.clock.now(),
        now: ctx.clock.now(),
        maxAttempts: 3,
      }),
    ).toBe("pending");
    const after = mustExistRow(
      rowOf<{
        status: string;
        attempts: number;
      }>(ctx.db.query("SELECT status, attempts FROM outbox WHERE id = ?").get(row.id)),
      "row",
    );
    expect(after.status).toBe("pending");
    expect(after.attempts).toBe(1);
  });
});

describe("bench: leases", () => {
  function leaseCtx() {
    const ctx = makeCtx({ attach: true });
    return ctx;
  }

  test("19 acquire gives ownership", () => {
    const ctx = leaseCtx();
    expect(mustExist(getActiveLease(ctx.db, ctx.sessionId), "getActiveLease(ctx.db, ctx.sessionId)").owner_id).toBe(
      "daemon-a",
    );
  });

  test("20 a second owner cannot acquire a valid lease", () => {
    const ctx = leaseCtx();
    expect(
      acquireLease(ctx.db, { sessionId: ctx.sessionId, ownerId: "b", ttlMs: 60_000, now: ctx.clock.now() }),
    ).toBeNull();
  });

  test("21 an expired lease is reclaimed on attach", () => {
    const ctx = leaseCtx();
    ctx.clock.advance(61_000);
    const other = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "b",
      workspaceRoot: ctx.root,
    });
    other.attachSession(ctx.sessionId, "bench");
    expect(mustExist(getActiveLease(ctx.db, ctx.sessionId), "getActiveLease(ctx.db, ctx.sessionId)").owner_id).toBe(
      "b",
    );
  });

  test("22 release frees the lease", () => {
    const ctx = leaseCtx();
    const lease = mustExist(getActiveLease(ctx.db, ctx.sessionId), "getActiveLease(ctx.db, ctx.sessionId)");
    releaseLease(ctx.db, lease.id, ctx.clock.now());
    expect(
      mustExist(
        acquireLease(ctx.db, { sessionId: ctx.sessionId, ownerId: "b", ttlMs: 60_000, now: ctx.clock.now() }),
        "acquireLease(ctx.db, { sessionId: ctx.sessionId, o",
      ).owner_id,
    ).toBe("b");
  });

  test("23 heartbeat extends the expiry", () => {
    const ctx = leaseCtx();
    const lease = mustExist(getActiveLease(ctx.db, ctx.sessionId), "getActiveLease(ctx.db, ctx.sessionId)");
    const before = lease.expires_at;
    expect(
      heartbeatLease(ctx.db, { leaseId: lease.id, ownerId: "daemon-a", ttlMs: 120_000, now: ctx.clock.now() }),
    ).toBe(true);
    expect(
      mustExist(getActiveLease(ctx.db, ctx.sessionId), "getActiveLease(ctx.db, ctx.sessionId)").expires_at,
    ).toBeGreaterThan(before);
  });

  test("24 a heartbeat from a non-owner is refused", () => {
    const ctx = leaseCtx();
    const lease = mustExist(getActiveLease(ctx.db, ctx.sessionId), "getActiveLease(ctx.db, ctx.sessionId)");
    expect(heartbeatLease(ctx.db, { leaseId: lease.id, ownerId: "b", ttlMs: 60_000, now: ctx.clock.now() })).toBe(
      false,
    );
  });
});

describe("bench: budgets and safety", () => {
  function budgetCtx(workspace: Record<string, number>) {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-bench-"));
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
        policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true },
        budgets: { workspace },
      },
    });
    const workspaceRow = mustExist(
      conductor.registerWorkspace({ name: "b", rootPath: root }),
      "conductor.registerWorkspace({ name:  b , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspaceRow.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "bench");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    conductor.submitPlan(plan.id);
    return { db, clock, conductor, plan, workspaceRow, runtime };
  }

  test("25 a zero concurrency budget blocks dispatch", async () => {
    const ctx = budgetCtx({ maxConcurrent: 0 });
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
  });

  test("26 a zero attempt budget blocks dispatch", async () => {
    const ctx = budgetCtx({ maxAttempts: 0 });
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
  });

  test("27 a normal budget dispatches and charges one attempt", async () => {
    const ctx = budgetCtx({ maxAttempts: 5, maxConcurrent: 3 });
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
    const budget = mustExistRow(
      rowOf<{ used_attempts: number }>(ctx.db.query("SELECT used_attempts FROM budgets LIMIT 1").get()),
      "row",
    );
    expect(budget.used_attempts).toBe(1);
  });

  test("28 the kill switch stops dispatch and resume restores it", async () => {
    const ctx = budgetCtx({ maxAttempts: 5, maxConcurrent: 3 });
    ctx.conductor.stop("bench");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    ctx.conductor.resume("bench");
    expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
  });

  test("29 a workspace cap of two allows two of three plans", async () => {
    const ctx = budgetCtx({ maxAttempts: 50, maxConcurrent: 2 });
    const extra = ["rt-2", "rt-3"].map((id) => {
      ctx.runtime.addSession(id, "ws");
      const session = ctx.conductor.ensureSession({ workspaceId: ctx.workspaceRow.id, runtimeSessionId: id });
      ctx.conductor.attachSession(session.id, "bench");
      const extraPlan = ctx.conductor.createPlan({
        sessionId: session.id,
        title: `extra ${id}`,
        goal: "g",
        steps: [{ key: "s", title: "s", description: "d", acceptance: [] }],
      });
      // autoAcceptPlans is on in this context, so submitting activates it.
      ctx.conductor.submitPlan(extraPlan.id);
      return session;
    });
    expect(extra.length).toBe(2);
    expect(await ctx.conductor.dispatchReadySteps()).toBe(2);
    expect(countRunningRunsForWorkspace(ctx.db, ctx.workspaceRow.id)).toBe(2);
  });

  test("30 finished runs are not counted against the workspace cap", async () => {
    const ctx = budgetCtx({ maxAttempts: 50, maxConcurrent: 3 });
    await ctx.conductor.tick();
    expect(countRunningRunsForWorkspace(ctx.db, ctx.workspaceRow.id)).toBe(1);
    await ctx.conductor.tick();
    expect(countRunningRunsForWorkspace(ctx.db, ctx.workspaceRow.id)).toBe(0);
  });
});
