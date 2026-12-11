import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { setStewardPaused } from "#src/capabilities/steward/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { MIGRATIONS, migrate, openDatabase } from "#src/shared/db.ts";
import { projectDir, standInCompliantCheck } from "#test/helpers.ts";

const PROJECT_ROOT = projectDir();

function setup() {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-loop-"));
  const prompts: string[] = [];
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_sessionId, prompt) => {
      prompts.push(prompt);
      const key = /## Current step\n(\w+):/.exec(prompt)?.[1];
      if (key === "s1") writeFileSync(join(root, "a.txt"), "one");
      if (key === "s2") writeFileSync(join(root, "b.txt"), "two");
    },
  });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    checkTarget: standInCompliantCheck,
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: { ...DEFAULT_CONFIG, policy: DEFAULT_CONFIG.policy },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "loop", rootPath: root }),
    "conductor.registerWorkspace({ name:  loop , rootPa",
  );
  setStewardPaused(db, workspace.id, true, clock.now());
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, clock, runtime, conductor, root, session, prompts };
}

async function startPlan(ctx: ReturnType<typeof setup>, steps: Parameters<Conductor["createPlan"]>[0]["steps"]) {
  const plan = ctx.conductor.createPlan({ sessionId: ctx.session.id, title: "p", goal: "g", steps });
  const submitted = ctx.conductor.submitPlan(plan.id);
  await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
  return plan;
}

const TWO_STEPS = [
  {
    key: "s1",
    title: "first",
    description: "write a",
    acceptance: [{ kind: "file" as const, path: "a.txt", contains: "one" }],
  },
  {
    key: "s2",
    title: "second",
    description: "write b",
    dependsOn: ["s1"],
    acceptance: [{ kind: "file" as const, path: "b.txt", contains: "two" }],
  },
];

describe("the session loop", () => {
  test("every prompt is a delta: step, acceptance and a pointer to the plan, never the goal", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    for (let i = 0; i < 10 && getPlan(ctx.db, plan.id)?.status !== "done"; i++) await ctx.conductor.tick();
    expect(ctx.prompts.length).toBe(2);
    for (const prompt of ctx.prompts) {
      expect(prompt).not.toContain("## Goal");
      expect(prompt).not.toContain("## Constraints");
      expect(prompt).toContain(`Plan document: .conductor/plans/${plan.id}.md`);
      expect(prompt).toContain("## Current step");
      expect(prompt).toContain("## Verification");
    }
    expect(ctx.prompts[0]).toContain("s1: first");
    expect(ctx.prompts[1]).toContain("s2: second");
  });

  test("the plan document is written into the workspace and tracks step state", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    await ctx.conductor.tick();
    const file = join(ctx.root, ".conductor", "plans", `${plan.id}.md`);
    const first = readFileSync(file, "utf8");
    expect(first).toContain("# Plan: p");
    expect(first).toContain("Goal: g");
    expect(first).toContain("s1: first");
    expect(first).toContain("s2: second [pending");
    expect(first).toContain("## Rules");
    await ctx.conductor.tick();
    const second = readFileSync(file, "utf8");
    expect(second).toContain("s1: first [done");
    expect(second).toContain("Current step: s2");
  });

  test("every step is injected into the same runtime session, never a new chat", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    for (let i = 0; i < 10 && getPlan(ctx.db, plan.id)?.status !== "done"; i++) await ctx.conductor.tick();
    const runs = listRuns(ctx.db);
    expect(runs.length).toBe(2);
    expect(new Set(runs.map((r) => r.session_id)).size).toBe(1);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
  });

  test("a run past maxRunMs is interrupted and retried even while the runtime says busy", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at) VALUES ('r-hung', ?, ?, 1, 'running', ?, 0, 0)",
      )
      .run(step.id, ctx.session.id, ctx.clock.now() - 61 * 60_000);
    ctx.db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(step.id);
    ctx.runtime.setSessionStatus("rt-1", "busy");
    await ctx.conductor.tick();
    expect(ctx.runtime.interrupts).toEqual(["rt-1"]);
    expect(
      mustExist(
        listRuns(ctx.db).find((r) => r.id === "r-hung"),
        "listRuns(ctx.db).find((r) => r.id ===  r-hung )",
      ).status,
    ).toBe("failed");
    const audit = rowsOf<{
      action: string;
    }>(ctx.db.query("SELECT action FROM audit_log WHERE action = 'run.timed_out'").all());
    expect(audit.length).toBe(1);
    // The step is queued for repair; it is not dispatched while the runtime is busy.
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("repairing");
  });

  test("a run with no runtime activity is interrupted as stalled", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at) VALUES ('r-stall', ?, ?, 1, 'running', ?, 0, 0)",
      )
      .run(step.id, ctx.session.id, ctx.clock.now() - 60 * 60_000);
    ctx.db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(step.id);
    ctx.runtime.setSessionStatus("rt-1", "busy");
    // Last activity is 50 minutes ago, past the 45 minute stall window.
    ctx.runtime.setLastActivity("rt-1", ctx.clock.now() - 50 * 60_000);
    await ctx.conductor.tick();
    expect(ctx.runtime.interrupts).toContain("rt-1");
    expect(
      mustExist(
        listRuns(ctx.db).find((r) => r.id === "r-stall"),
        "listRuns(ctx.db).find((r) => r.id ===  r-stall )",
      ).status,
    ).toBe("failed");
    const audit = rowsOf<{
      action: string;
    }>(ctx.db.query("SELECT action FROM audit_log WHERE action = 'run.stalled'").all());
    expect(audit.length).toBe(1);
  });

  test("a stalled run's error is carried into the repair prompt", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at) VALUES ('r-stall2', ?, ?, 1, 'running', ?, 0, 0)",
      )
      .run(step.id, ctx.session.id, ctx.clock.now() - 60 * 60_000);
    ctx.db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(step.id);
    ctx.runtime.setSessionStatus("rt-1", "busy");
    ctx.runtime.setLastActivity("rt-1", ctx.clock.now() - 50 * 60_000);
    await ctx.conductor.tick();
    // The step repaired; the next prompt must mention the stall.
    ctx.runtime.setSessionStatus("rt-1", "idle");
    await ctx.conductor.tick();
    const lastPrompt = mustExist(ctx.prompts.at(-1), "ctx.prompts.at(-1)");
    expect(lastPrompt).toContain("## Previous attempt");
    expect(lastPrompt).toContain("no activity for");
  });

  test("a run with recent activity is left alone", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at) VALUES ('r-busy', ?, ?, 1, 'running', ?, 0, 0)",
      )
      .run(step.id, ctx.session.id, ctx.clock.now() - 30 * 60_000);
    ctx.db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(step.id);
    ctx.runtime.setSessionStatus("rt-1", "busy");
    ctx.runtime.setLastActivity("rt-1", ctx.clock.now() - 60_000);
    await ctx.conductor.tick();
    expect(ctx.runtime.interrupts).not.toContain("rt-1");
    expect(
      mustExist(
        listRuns(ctx.db).find((r) => r.id === "r-busy"),
        "listRuns(ctx.db).find((r) => r.id ===  r-busy )",
      ).status,
    ).toBe("running");
  });

  test("maxRunMs 0 disables the watchdog", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const runtime = new FakeRuntime({ now: () => clock.now() });
    runtime.addSession("rt", "ws");
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "d",
      workspaceRoot: PROJECT_ROOT,
      config: { ...DEFAULT_CONFIG, daemon: { ...DEFAULT_CONFIG.daemon, maxRunMs: 0 } },
    });
    expect(await conductor.reapTimedOutRuns()).toBe(0);
  });

  test("a stale running run survives while the runtime is busy", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at) VALUES ('r-stale', ?, ?, 1, 'running', ?, 0, 0)",
      )
      .run(step.id, ctx.session.id, ctx.clock.now() - 20 * 60_000);
    ctx.db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(step.id);
    ctx.runtime.setSessionStatus("rt-1", "busy");
    await ctx.conductor.tick();
    expect(
      mustExist(
        listRuns(ctx.db).find((r) => r.id === "r-stale"),
        "listRuns(ctx.db).find((r) => r.id ===  r-stale )",
      ).status,
    ).toBe("running");
  });

  test("a stale running run becomes uncertain when the runtime is idle, then retries", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    ctx.db
      .query(
        "INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at) VALUES ('r-stale', ?, ?, 1, 'running', ?, 0, 0)",
      )
      .run(step.id, ctx.session.id, ctx.clock.now() - 60 * 60_000);
    ctx.db.query("UPDATE steps SET status = 'running', attempt_count = 1 WHERE id = ?").run(step.id);
    ctx.runtime.setSessionStatus("rt-1", "idle");

    await ctx.conductor.tick();
    expect(
      mustExist(
        listRuns(ctx.db).find((r) => r.id === "r-stale"),
        "listRuns(ctx.db).find((r) => r.id ===  r-stale )",
      ).status,
    ).toBe("uncertain");

    ctx.clock.advance(6 * 60_000);
    await ctx.conductor.tick();
    expect(
      mustExist(
        listRuns(ctx.db).find((r) => r.id === "r-stale"),
        "listRuns(ctx.db).find((r) => r.id ===  r-stale )",
      ).status,
    ).toBe("cancelled");
    // The loop immediately dispatches the next attempt in the same chat.
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").attempt_count).toBe(2);
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("running");
  });
});

describe("migrations", () => {
  test("all migrations apply and the sessions table is up to date", () => {
    const db = openDatabase(":memory:");
    const columns = rowsOf<{ name: string }>(db.query("PRAGMA table_info(sessions)").all()).map((c) => c.name);
    expect(columns).toContain("classification_score");
    const versions = rowsOf<{ version: number }>(
      db.query("SELECT version FROM schema_migrations ORDER BY version").all(),
    ).map((v) => v.version);
    expect(versions).toEqual(MIGRATIONS.map((m) => m.version));
    db.close();
  });

  test("migrating is idempotent", () => {
    const db = openDatabase(":memory:");
    expect(() => migrate(db, MIGRATIONS)).not.toThrow();
    expect(
      mustExistRow(rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM schema_migrations").get()), "row").n,
    ).toBe(MIGRATIONS.length);
    db.close();
  });
});

describe("ownership", () => {
  test("a failed step is never skipped: its dependents never run", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, [
      {
        key: "s1",
        title: "broken",
        description: "d",
        acceptance: [{ kind: "file", path: "never.txt", contains: "x" }],
        maxAttempts: 1,
      },
      { key: "s2", title: "dependent", description: "d", dependsOn: ["s1"], acceptance: [] },
    ]);
    for (let i = 0; i < 8; i++) await ctx.conductor.tick();
    const steps = getPlanSteps(ctx.db, plan.id);
    expect(
      mustExist(
        steps.find((s) => s.key === "s1"),
        "steps.find((s) => s.key ===  s1 )",
      ).status,
    ).toBe("blocked");
    expect(
      mustExist(
        steps.find((s) => s.key === "s2"),
        "steps.find((s) => s.key ===  s2 )",
      ).status,
    ).toBe("pending");
    const dependentRuns = mustExistRow(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM runs r JOIN steps s ON s.id = r.step_id WHERE s.key = 's2'").get(),
      ),
      "row",
    );
    expect(dependentRuns.n).toBe(0);
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("blocked");
  });
});

describe("blocked plans", () => {
  test("unblocking the last blocked step reactivates the plan", async () => {
    const ctx = setup();
    const plan = await startPlan(ctx, TWO_STEPS);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]");
    ctx.conductor.db.query("UPDATE steps SET status = 'blocked' WHERE id = ?").run(step.id);
    ctx.conductor.db.query("UPDATE plans SET status = 'blocked' WHERE id = ?").run(plan.id);
    const { unblockStep } = await import("#src/engine/domain.ts");
    const { startStepAttempt } = await import("#src/capabilities/runs/index.ts");
    ctx.db.query("UPDATE steps SET attempt_count = max_attempts WHERE id = ?").run(step.id);
    unblockStep(ctx.db, step.id, ctx.clock.now());
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("active");
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("ready");
    // An exhausted step gets one more attempt, or "ready" would be a lie.
    expect(() =>
      startStepAttempt(ctx.db, { stepId: step.id, sessionId: ctx.session.id, now: ctx.clock.now() }),
    ).not.toThrow();
  });

  test("a run failure that exhausts attempts blocks its plan", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    class SendFails extends FakeRuntime {
      override async sendPrompt(): Promise<never> {
        await Promise.resolve();
        throw new Error("thread failed");
      }
    }
    const runtime = new SendFails({ now: () => clock.now() });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "d",
      workspaceRoot: PROJECT_ROOT,
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "w", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  w , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "t");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "s", description: "d", acceptance: [], maxAttempts: 1 }],
    });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "t");
    await conductor.tick();
    expect(mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status).toBe("blocked");
  });
});
