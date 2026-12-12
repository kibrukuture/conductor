import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { runCli } from "#src/app/cli/run.ts";
import { getPlan, getPlanSteps, planSummary } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime/fake.ts";
import { checkT3Cli, recordT3CliCheck } from "#src/runtime/t3-cli-contract.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const PERIOD = new Date(NOW).toISOString().slice(0, 10);

function config(overrides: Partial<ConductorConfig> = {}): ConductorConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    policy: { ...DEFAULT_CONFIG.policy },
  };
}

interface World {
  readonly conductor: Conductor;
  readonly db: Database;
  readonly runtime: FakeRuntime;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly planId: string;
  readonly root: string;
  readonly stepKeys: string[];
  advance(ms: number): void;
}

function world(
  options: {
    settings?: Partial<ConductorConfig>;
    budget?: { maxAttempts?: number; maxConcurrent?: number; usedAttempts?: number };
  } = {},
): World {
  let now = NOW;
  const db = openDatabase(":memory:");
  const root = mkdtempSync(join(tmpdir(), "conductor-dispatch-"));
  const runtime = new FakeRuntime();
  const conductor = new Conductor({
    db,
    clock: { now: () => now },
    runtime,
    runtimes: { [runtime.id]: runtime },
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: config(options.settings),
  });
  const workspace = conductor.registerWorkspace({ name: "dispatch", rootPath: root });
  if (!workspace) throw new Error("workspace was not registered");
  runtime.addSession("rt-1", workspace.id);
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  if (options.budget) {
    db.query(
      `INSERT INTO budgets (id, scope, scope_id, period, max_attempts, max_concurrent, used_attempts, created_at, updated_at)
       VALUES ('bg1', 'day', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      workspace.id,
      PERIOD,
      options.budget.maxAttempts ?? null,
      options.budget.maxConcurrent ?? null,
      options.budget.usedAttempts ?? 0,
      NOW,
      NOW,
    );
  }
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "Dispatch diagnostics",
    goal: "prove every gate",
    steps: [
      { key: "alpha", title: "Alpha", description: "first", acceptance: [{ kind: "command", command: "true" }] },
      {
        key: "beta",
        title: "Beta",
        description: "second",
        dependsOn: ["alpha"],
        acceptance: [{ kind: "command", command: "true" }],
      },
    ],
  });
  conductor.submitPlan(plan.id);
  return {
    conductor,
    db,
    runtime,
    workspaceId: workspace.id,
    sessionId: session.id,
    planId: plan.id,
    root,
    stepKeys: ["alpha", "beta"],
    advance(ms: number) {
      now += ms;
    },
  };
}

function stepOf(db: Database, planId: string, key: string) {
  const step = getPlanSteps(db, planId).find((candidate) => candidate.key === key);
  if (!step) throw new Error(`no step ${key}`);
  return step;
}

function addRun(db: Database, stepId: string, sessionId: string, status = "running"): void {
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)",
  ).run(`rn-${stepId}-${status}`, stepId, sessionId, status, NOW, NOW, NOW);
}

describe("dispatch diagnostics", () => {
  test("a ready step with a healthy environment passes every gate", async () => {
    const w = world();
    const report = await w.conductor.explainStep("alpha");
    expect(report.plan?.status).toBe("active");
    expect(report.step.status).toBe("ready");
    expect(report.explanation.decision).toEqual({ ok: true });
    const gates = report.explanation.checks.map((check) => check.gate);
    expect(gates).toContain("kill_switch");
    expect(gates).toContain("disk");
    expect(gates).toContain("lease_held");
    expect(gates).toContain("budget_exhausted");
    expect(gates).toContain("concurrency_limit");
    expect(gates).toContain("thread_busy");
    expect(gates).toContain("runtime_unhealthy");
    expect(report.explanation.checks.every((check) => check.ok)).toBe(true);
  });

  test("each local gate names itself", async () => {
    const kill = world();
    kill.conductor.stop("test stop");
    expect((await kill.conductor.explainStep("alpha")).explanation.decision).toMatchObject({ gate: "kill_switch" });

    const paused = world();
    paused.conductor.pausePlan(paused.planId);
    expect((await paused.conductor.explainStep("alpha")).explanation.decision).toMatchObject({
      gate: "plan_not_active",
    });

    const detached = world();
    detached.db.query("UPDATE sessions SET detached_at = ? WHERE id = ?").run(NOW, detached.sessionId);
    expect((await detached.conductor.explainStep("alpha")).explanation.decision).toMatchObject({
      gate: "session_detached",
    });

    const unknown = world();
    unknown.db.query("UPDATE steps SET runtime = 'nope' WHERE key = 'alpha'").run();
    expect((await unknown.conductor.explainStep("alpha")).explanation.decision).toMatchObject({
      gate: "runtime_unknown",
    });

    const leased = world();
    leased.db
      .query("UPDATE leases SET owner_id = 'other-daemon', expires_at = ? WHERE session_id = ? AND released_at IS NULL")
      .run(NOW + 60_000, leased.sessionId);
    expect((await leased.conductor.explainStep("alpha")).explanation.decision).toMatchObject({
      gate: "lease_held",
      detail: "lease held by other-daemon until 1700000060000",
    });
  });

  test("an exhausted attempt budget is named with the numbers", async () => {
    const w = world({ budget: { maxAttempts: 3, usedAttempts: 3 } });
    const decision = (await w.conductor.explainStep("alpha")).explanation.decision;
    expect(decision).toMatchObject({ gate: "budget_exhausted", detail: "attempt budget exhausted" });

    const status = mustExist(
      checkedRow(
        z.object({
          dispatch_blocked: z.object({ gate: z.string() }).nullable(),
          budget_attempts_used: z.number(),
          budget_attempts_max: z.number(),
        }),
        w.conductor.status(),
      ),
      "row",
    );
    expect(status.budget_attempts_used).toBe(3);
    expect(status.budget_attempts_max).toBe(3);
  });

  test("a full workspace names concurrency, not the attempt budget", async () => {
    const w = world({ budget: { maxConcurrent: 1 } });
    addRun(w.db, stepOf(w.db, w.planId, "beta").id, w.sessionId);
    const decision = (await w.conductor.explainStep("alpha")).explanation.decision;
    expect(decision).toMatchObject({ gate: "concurrency_limit", detail: "concurrency limit reached" });
  });

  test("a live turn is thread_busy with the run and its start time", async () => {
    const w = world();
    addRun(w.db, stepOf(w.db, w.planId, "alpha").id, w.sessionId);
    const decision = (await w.conductor.explainStep("alpha")).explanation.decision;
    expect(decision).toMatchObject({ gate: "thread_busy" });
    if (!decision.ok) {
      expect(decision.detail).toContain("is running");
      expect(decision.since).toBe(NOW);
    }
  });

  test("a runtime that reports busy is thread_busy with the recorded timestamp", async () => {
    const w = world();
    w.runtime.setSessionStatus("rt-1", "busy");
    w.db.query("UPDATE sessions SET thread_busy_since = ? WHERE id = ?").run(NOW - 5_000, w.sessionId);
    const decision = (await w.conductor.explainStep("alpha")).explanation.decision;
    expect(decision).toMatchObject({ gate: "thread_busy", since: NOW - 5_000 });
    if (!decision.ok) expect(decision.detail).toContain("runtime session rt-1 is busy");
  });

  test("an unhealthy runtime is named before a send is attempted", async () => {
    const w = world();
    w.conductor.health.recordFailure("opencode", NOW);
    expect((await w.conductor.explainStep("alpha")).explanation.decision).toMatchObject({
      gate: "runtime_unhealthy",
    });
  });

  test("a refusal is attached to the step, read by status, and cleared on success", async () => {
    const w = world({ budget: { maxAttempts: 1, usedAttempts: 1 } });
    expect(await w.conductor.startStep(stepOf(w.db, w.planId, "alpha").id)).toBe(false);

    const blocked = mustExist(
      checkedRow(
        z.object({
          dispatch_blocked: z.object({ stepKey: z.string(), gate: z.string(), detail: z.string() }).nullable(),
        }),
        w.conductor.status(),
      ),
      "row",
    );
    expect(blocked.dispatch_blocked).toMatchObject({ stepKey: "alpha", gate: "budget_exhausted" });
    expect(getPlanSteps(w.db, w.planId).find((step) => step.key === "alpha")?.dispatch_blocked_json).toContain(
      "budget_exhausted",
    );

    const audits = mustExist(
      checkedRow(
        countRowSchema,
        w.db
          .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'dispatch.blocked' AND entity_id = ?")
          .get(w.planId),
      ),
      "row",
    );
    expect(audits.n).toBe(1);
  });

  test("activation preflight records the gate and the plan summary says it", () => {
    const w = world({ budget: { maxAttempts: 2, usedAttempts: 2 } });
    const status = mustExist(
      checkedRow(z.object({ dispatch_blocked: z.object({ gate: z.string() }).nullable() }), w.conductor.status()),
      "row",
    );
    expect(status.dispatch_blocked).toMatchObject({ gate: "budget_exhausted" });
    const plan = getPlan(w.db, w.planId);
    if (!plan) throw new Error("plan disappeared");
    const step = stepOf(w.db, w.planId, "alpha");
    const document = planSummary(w.conductor, plan, step);
    expect(document).toContain("Dispatch: waiting on budget_exhausted (attempt budget exhausted)");
    expect(document.startsWith("Plan:")).toBe(true);
  });

  test("releasing a budget needs a destructive token and records the change", () => {
    const w = world({ budget: { maxAttempts: 2, usedAttempts: 2 } });
    expect(() => w.conductor.setBudget({ attempts: 8, reason: "plan needs more tries" })).toThrow("approval required");
    const issued = w.conductor.issueApprovalToken({
      kind: "destructive_action",
      payload: { tool: "conductor_budget_set" },
    });
    const updated = w.conductor.setBudget({
      attempts: 8,
      reason: "plan needs more tries",
      approvalToken: issued.token,
    });
    expect(updated.max_attempts).toBe(8);
    const changed = mustExist(
      checkedRow(
        countRowSchema,
        w.db
          .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'budget.changed' AND entity_id = ?")
          .get(updated.id),
      ),
      "row",
    );
    expect(changed.n).toBe(1);
    const status = mustExist(checkedRow(z.object({ budget_attempts_max: z.number() }), w.conductor.status()), "row");
    expect(status.budget_attempts_max).toBe(8);
  });

  test("a stale thread is reported, audited once and released", () => {
    const w = world();
    const stall = w.conductor.config.daemon.stallMs;
    w.db.query("UPDATE sessions SET thread_busy_since = ? WHERE id = ?").run(NOW - stall - 1_000, w.sessionId);
    expect(w.conductor.reapStaleThreads()).toBe(1);
    const audits = mustExist(
      checkedRow(
        countRowSchema,
        w.db
          .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'thread.stale_running' AND entity_id = ?")
          .get(w.sessionId),
      ),
      "row",
    );
    expect(audits.n).toBe(1);
    const session = mustExist(
      checkedRow(
        z.object({ thread_busy_since: z.number().nullable() }),
        w.db.query("SELECT thread_busy_since FROM sessions WHERE id = ?").get(w.sessionId),
      ),
      "row",
    );
    expect(session.thread_busy_since).toBeNull();
    expect(w.conductor.reapStaleThreads()).toBe(0);
  });

  test("the T3 CLI contract checks version and JSON, and a parse failure is visible", () => {
    const directory = mkdtempSync(join(tmpdir(), "conductor-t3-"));
    const good = join(directory, "t3-good");
    writeFileSync(
      good,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "t3 1.2.3"; exit 0; fi\nif [ "$1" = "thread" ]; then echo \'{"id":"t1"}\'; exit 0; fi\nexit 1\n',
    );
    chmodSync(good, 0o755);
    const okCheck = checkT3Cli({ now: NOW, command: good, threadId: "t1" });
    expect(okCheck.version).toBe("t3 1.2.3");
    expect(okCheck.isJsonOk).toBe(true);
    expect(okCheck.error).toBeNull();

    const bad = join(directory, "t3-bad");
    writeFileSync(
      bad,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "t3 1.2.3"; exit 0; fi\nif [ "$1" = "thread" ]; then echo "not json"; exit 0; fi\nexit 1\n',
    );
    chmodSync(bad, 0o755);
    const badCheck = checkT3Cli({ now: NOW, command: bad, threadId: "t1" });
    expect(badCheck.isJsonOk).toBe(false);
    expect(badCheck.error).toContain("unparseable thread JSON");
    const db = openDatabase(":memory:");
    recordT3CliCheck(db, badCheck, NOW);
    const stored = mustExist(
      checkedRow(
        countRowSchema,
        db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 't3.contract_checked'").get(),
      ),
      "row",
    );
    expect(stored.n).toBe(1);
  });

  test("conductor why prints the decision and one line per gate", async () => {
    const w = world({ budget: { maxAttempts: 1, usedAttempts: 1 } });
    let output = "";
    const code = await runCli(["why", "alpha"], {
      conductor: w.conductor,
      config: w.conductor.config,
      db: w.db,
      out: (text: string) => {
        output += text;
      },
      err: () => {},
    });
    expect(code).toBe(0);
    expect(output).toContain('"gate": "budget_exhausted"');
    expect(output).toContain('"checks"');
    expect(output).toContain('"kill_switch"');
  });
});
