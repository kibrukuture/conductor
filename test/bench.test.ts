/**
 * Conductor bench: a scoped, repeatable benchmark of the whole pipeline.
 * Every case is deterministic (fixed clock, in-memory SQLite, fake runtime), so
 * the numbers are comparable between runs.
 *
 *   bun test test/bench.test.ts
 */
import { describe, expect, test } from "bun:test";
import { classify } from "#src/agent/classifier.ts";
import { requestFromPayload, resolvePermission } from "#src/agent/policy.ts";
import { composePrompt } from "#src/agent/prompt.ts";
import { runAcceptance } from "#src/agent/verify.ts";
import { getActiveLease } from "#src/capabilities/leases/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { claimOutbox, listTasks, recoverOutbox } from "#src/engine/domain.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { makeCtx, projectDir, THREE_STEPS } from "#test/helpers.ts";

const PROJECT_ROOT = projectDir();

const bench = (name: string, fn: () => Promise<void> | void) => test(`bench: ${name}`, fn);

describe("conductor bench", () => {
  // ------------------------------------------------------------ classifier
  bench("01 classifier keeps a one-line question ephemeral", () => {
    const result = classify("What does the lease table do?");
    expect(result.decision).toBe("ephemeral");
    expect(result.score).toBeLessThan(30);
  });

  bench("02 classifier keeps a one-file bug fix ephemeral", () => {
    expect(classify("Fix the null check in src/foo.ts").decision).toBe("ephemeral");
  });

  bench("03 classifier asks for a feature build", () => {
    expect(classify("Build a REST API with auth, tests, and docs").decision).toBe("ask");
  });

  bench("04 classifier treats a migration as plan-based", () => {
    const short = classify("Migrate the Postgres schema to SQLite across the data layer, run the test suite");
    expect(short.decision).not.toBe("ephemeral");
    expect(short.score).toBeGreaterThanOrEqual(60);
    const full = classify(
      "Migrate the Postgres schema to SQLite across the data layer, keep the API stable, run the test suite",
    );
    expect(full.decision).toBe("propose");
  });

  bench("05 classifier always honors /conductor", () => {
    expect(classify("/conductor refactor the scheduler").score).toBe(100);
  });

  // ---------------------------------------------------------------- policy
  bench("06 policy auto-approves a workspace edit", () => {
    expect(resolvePermission({ kind: "write", path: "src/a.ts" }, "safe").action).toBe("approve");
  });

  bench("07 policy denies a default-branch push", () => {
    expect(resolvePermission({ kind: "shell", command: "git push origin main" }, "safe").action).toBe("deny");
  });

  bench("08 policy asks before a merge", () => {
    expect(resolvePermission({ kind: "shell", command: "gh pr merge 12" }, "safe").action).toBe("ask");
  });

  bench("09 policy normalizes runtime payloads", () => {
    const request = requestFromPayload({ tool: "bash", command: ["git", "push", "--force", "origin", "x"] });
    expect(resolvePermission(request, "all").action).toBe("deny");
  });

  // ----------------------------------------------------------- state machine
  bench("10 dependency gating holds the next step until the first is done", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "gate", goal: "g", steps: THREE_STEPS });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "bench");
    const first = getPlanSteps(ctx.db, plan.id);
    expect(
      mustExist(
        first.find((s) => s.key === "s1"),
        "first.find((s) => s.key ===  s1 )",
      ).status,
    ).toBe("ready");
    expect(
      mustExist(
        first.find((s) => s.key === "s2"),
        "first.find((s) => s.key ===  s2 )",
      ).status,
    ).toBe("pending");
    await ctx.conductor.tick();
    const after = getPlanSteps(ctx.db, plan.id);
    expect(
      mustExist(
        after.find((s) => s.key === "s1"),
        "after.find((s) => s.key ===  s1 )",
      ).status,
    ).not.toBe("pending");
    expect(
      mustExist(
        after.find((s) => s.key === "s2"),
        "after.find((s) => s.key ===  s2 )",
      ).status,
    ).toBe("pending");
  });

  bench("11 a step repairs then blocks after max attempts", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "always fails",
      goal: "g",
      steps: [
        {
          key: "s1",
          title: "never satisfies",
          description: "d",
          acceptance: [{ kind: "file", path: "does-not-exist.txt", contains: "x" }],
          maxAttempts: 2,
        },
      ],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "bench");
    for (
      let i = 0;
      i < 8 && mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status !== "blocked";
      i++
    )
      await ctx.conductor.tick();
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("blocked");
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("blocked");
  });

  bench("12 a plan is done only when every step is done", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "done", goal: "g", steps: THREE_STEPS });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "bench");
    for (let i = 0; i < 20 && mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status !== "done"; i++) {
      if (mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status === "done") break;
      const planNow = mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)");
      expect(
        getPlanSteps(ctx.db, plan.id).some((s) =>
          ["pending", "ready", "running", "verifying", "repairing"].includes(s.status),
        ) ||
          planNow.status === "done" ||
          planNow.final_check_status !== "passed",
      ).toBe(true);
      await ctx.conductor.tick();
    }
    expect(mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status).toBe("done");
    expect(getPlanSteps(ctx.db, plan.id).every((s) => s.status === "done")).toBe(true);
  });

  // ---------------------------------------------------------------- dedupe
  bench("13 a duplicate integration event creates one task", async () => {
    const ctx = makeCtx();
    const event = {
      source: "linear",
      sourceEventId: "issue:ABC-1:t",
      type: "integration_task_created" as const,
      payload: {
        task: { source: "linear", sourceId: "ABC-1", title: "ABC-1", dedupeKey: "linear:issue:ABC-1:t" },
        raw: {},
      },
      receivedAt: ctx.clock.now(),
    };
    expect(ctx.conductor.ingestIntegrationEvent(event)).toBe(true);
    expect(ctx.conductor.ingestIntegrationEvent(event)).toBe(false);
    await ctx.conductor.processOutbox();
    await ctx.conductor.processOutbox();
    expect(listTasks(ctx.db).length).toBe(1);
  });

  // -------------------------------------------------------------- recovery
  bench("14 a run interrupted by a crash becomes uncertain, never succeeded", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "crash",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "bench");
    await ctx.conductor.dispatchReadySteps();
    expect(mustExist(listRuns(ctx.db)[0], "listRuns(ctx.db)[0]").status).toBe("running");
    await ctx.conductor.recover();
    expect(mustExist(listRuns(ctx.db)[0], "listRuns(ctx.db)[0]").status).toBe("uncertain");
  });

  bench("15 a second daemon cannot drive a leased session", () => {
    const ctx = makeCtx({ attach: true });
    const other = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "daemon-b",
      workspaceRoot: ctx.root,
    });
    expect(mustExist(getActiveLease(ctx.db, ctx.sessionId), "getActiveLease(ctx.db, ctx.sessionId)").owner_id).toBe(
      "daemon-a",
    );
    expect(() => other.attachSession(ctx.sessionId, "bench")).toThrow();
  });

  bench("16 an expired lease allows takeover", async () => {
    const ctx = makeCtx({ attach: true });
    ctx.clock.advance(61_000);
    const other = new Conductor({
      db: ctx.db,
      clock: ctx.clock,
      runtime: ctx.runtime,
      ownerId: "daemon-b",
      workspaceRoot: ctx.root,
    });
    const report = await other.recover();
    expect(report.expiredLeases).toBe(1);
    other.attachSession(ctx.sessionId, "bench");
    expect(mustExist(getActiveLease(ctx.db, ctx.sessionId), "getActiveLease(ctx.db, ctx.sessionId)").owner_id).toBe(
      "daemon-b",
    );
  });

  bench("17 a stale outbox lock is recovered", async () => {
    const ctx = makeCtx();
    ctx.conductor.ingestIntegrationEvent({
      source: "linear",
      sourceEventId: "issue:X:1",
      type: "integration_task_created",
      payload: { task: { source: "linear", sourceId: "X", title: "X", dedupeKey: "linear:issue:X:1" }, raw: {} },
      receivedAt: ctx.clock.now(),
    });
    expect(claimOutbox(ctx.db, { now: ctx.clock.now(), lockMs: 30_000 })).not.toBeNull();
    ctx.clock.advance(31_000);
    expect(recoverOutbox(ctx.db, ctx.clock.now())).toBe(1);
    await ctx.conductor.processOutbox();
    expect(listTasks(ctx.db).length).toBe(1);
  });

  // ---------------------------------------------------- prompt and verify
  bench("18 prompt composer stays in budget and redacts secrets", () => {
    const prompt = composePrompt(
      {
        goal: "g",
        step: { key: "s1", title: "t", description: "d" },
        acceptance: [{ kind: "command", command: "bun test" }],
        constraints: [],
        context: { taskBody: `token sk-abcdefghijklmnop ${"x".repeat(50_000)}` },
        verification: { command: "bun test", expected: "exit 0" },
      },
      { tokenBudget: 2_000 },
    );
    expect(prompt.tokens).toBeLessThan(4_000);
    expect(prompt.text).not.toContain("sk-abcdefghijklmnop");
    expect(prompt.text).toContain("## Verification");
  });

  bench("19 verification passes and fails a real command", async () => {
    const pass = await runAcceptance([{ kind: "command", command: "printf ok" }], { workspaceRoot: process.cwd() });
    const fail = await runAcceptance([{ kind: "command", command: "exit 4" }], { workspaceRoot: process.cwd() });
    expect(pass.hasPassed).toBe(true);
    expect(fail.hasPassed).toBe(false);
    expect(mustExist(fail.results[0], "fail.results[0]").exitCode).toBe(4);
  });

  bench("20 replaying an event twice produces the same state", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_000);
    const runtime = new FakeRuntime();
    const conductor = new Conductor({ db, clock, runtime, ownerId: "bench", workspaceRoot: PROJECT_ROOT });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "replay", rootPath: PROJECT_ROOT }),
      "conductor.registerWorkspace({ name:  replay , root",
    );
    conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt" });
    const event = {
      source: "sentry",
      sourceEventId: "issue:1:t",
      type: "integration_task_created" as const,
      payload: { task: { source: "sentry", sourceId: "1", title: "err", dedupeKey: "sentry:issue:1:t" }, raw: {} },
      receivedAt: clock.now(),
    };
    conductor.ingestIntegrationEvent(event);
    await conductor.processOutbox();
    const first = JSON.stringify(listTasks(db));
    conductor.ingestIntegrationEvent(event);
    await conductor.processOutbox();
    expect(JSON.stringify(listTasks(db))).toBe(first);
  });
});
