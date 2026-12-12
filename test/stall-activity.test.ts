import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Conductor } from "#src/engine/service.ts";
import { T3CliAdapter } from "#src/runtime/t3-cli.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const STALL_MS = 60_000;
const MAX_RUN_MS = 60 * 60_000;

function setup(options: { stale?: boolean; unreadable?: boolean } = {}): { ctx: TestCtx; conductor: Conductor } {
  const ctx = makeCtx({ attach: true });
  const now = ctx.clock.now();
  const updatedAt = options.stale === false ? new Date(now).toISOString() : new Date(now - 2 * STALL_MS).toISOString();
  const adapter = new T3CliAdapter({
    projectPath: ctx.root,
    bin: "t3",
    now: () => ctx.clock.now(),
    runner: async (args) => {
      await Promise.resolve();
      if (args[1] === "thread" && args[2] === "show") {
        if (options.unreadable) return { stdout: "", stderr: "no such thread", exitCode: 1 };
        return {
          stdout: JSON.stringify({
            thread: { threadId: args[3], status: "busy", latestRunId: "run:stale", updatedAt },
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "{}", stderr: "", exitCode: 0 };
    },
  });
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: adapter,
    workspaceRoot: ctx.root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy },
      daemon: { ...DEFAULT_CONFIG.daemon, stallMs: STALL_MS, maxRunMs: MAX_RUN_MS },
    },
  });
  const plan = conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "stall",
    goal: "reap a hung turn",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  conductor.submitPlan(plan.id);
  const step = mustExistRow(
    checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps WHERE plan_id = ?").get(plan.id)),
    "row",
  );
  const started = now - 2 * STALL_MS;
  ctx.db
    .query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, summary, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'running', ?, 'running', ?, ?)`,
    )
    .run("run-stall", step.id, ctx.sessionId, started, started, started);
  return { ctx, conductor };
}

function runStatus(ctx: TestCtx): string {
  return mustExistRow(
    checkedRow(z.object({ status: z.string() }), ctx.db.query("SELECT status FROM runs WHERE id = 'run-stall'").get()),
    "row",
  ).status;
}

function stalledAudits(ctx: TestCtx): number {
  return mustExistRow(
    checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'run.stalled'").get()),
    "row",
  ).n;
}

describe("stall activity", () => {
  test("a stale T3 thread is reaped before maxRunMs", async () => {
    const { ctx, conductor } = setup();
    expect(await conductor.reapStalledRuns()).toBe(1);
    expect(runStatus(ctx)).toBe("failed");
    expect(stalledAudits(ctx)).toBe(1);
  });

  test("a fresh thread is not reaped", async () => {
    const { ctx, conductor } = setup({ stale: false });
    expect(await conductor.reapStalledRuns()).toBe(0);
    expect(runStatus(ctx)).toBe("running");
    expect(stalledAudits(ctx)).toBe(0);
  });

  test("an unreadable thread is unknown, not a stall", async () => {
    const { ctx, conductor } = setup({ unreadable: true });
    expect(await conductor.reapStalledRuns()).toBe(0);
    expect(runStatus(ctx)).toBe("running");
    expect(stalledAudits(ctx)).toBe(0);
  });
});
