import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan, getPlanSteps, listPlans } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { SessionPool } from "#src/runtime/pool.ts";
import { FakeRuntime, type RuntimeSession, type WorkspaceRef } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

class CountingRuntime extends FakeRuntime {
  created = 0;
  override async createSession(
    workspace: WorkspaceRef,
    seed?: { title?: string; message?: string },
  ): Promise<RuntimeSession> {
    this.created++;
    return super.createSession(workspace, seed);
  }
}

function setup(maxIdle: number) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-pool-"));
  const runtime = new CountingRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, seatAllocation: false, graphAdmission: false },
      pool: { maxIdle },
    },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "p", rootPath: root }),
    "conductor.registerWorkspace({ name:  p , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  return { db, conductor, runtime, session, root };
}

function delegate(key: string, dependsOn: string[] = []) {
  return {
    key,
    title: `delegate ${key}`,
    description: "d",
    acceptance: [],
    dependsOn,
    delegate: {
      title: `child ${key}`,
      goal: "g",
      kind: "implement" as const,
      steps: [{ key: "w", title: "work", description: "d", acceptance: [] }],
    },
  };
}

describe("SessionPool", () => {
  test("release then acquire returns the same session", () => {
    const pool = new SessionPool(2);
    expect(pool.release({ id: "s1", role: "execute" })).toBe(true);
    expect(pool.acquire("execute")).toEqual({ id: "s1", role: "execute" });
    expect(pool.acquire("execute")).toBeUndefined();
  });

  test("a cap of one never grows", () => {
    const pool = new SessionPool(1);
    expect(pool.release({ id: "s1", role: "execute" })).toBe(true);
    expect(pool.release({ id: "s2", role: "execute" })).toBe(false);
    expect(pool.size("execute")).toBe(1);
  });

  test("a duplicate release does not duplicate", () => {
    const pool = new SessionPool(3);
    pool.release({ id: "s1", role: "plan" });
    expect(pool.release({ id: "s1", role: "plan" })).toBe(false);
    expect(pool.size()).toBe(1);
  });

  test("maxIdle 0 disables the pool", () => {
    const pool = new SessionPool(0);
    expect(pool.release({ id: "s1", role: "execute" })).toBe(false);
    expect(pool.acquire("execute")).toBeUndefined();
  });

  test("roles are separate", () => {
    const pool = new SessionPool(2);
    pool.release({ id: "s1", role: "plan" });
    expect(pool.acquire("execute")).toBeUndefined();
    expect(pool.acquire("plan")).toEqual({ id: "s1", role: "plan" });
  });
});

describe("warm subagent reuse", () => {
  async function runPlan(ctx: ReturnType<typeof setup>, planId: string, ticks = 40) {
    const submitted = ctx.conductor.submitPlan(planId);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    for (let i = 0; i < ticks && getPlan(ctx.db, planId)?.status !== "done"; i++) await ctx.conductor.tick();
    return mustExist(getPlan(ctx.db, planId), "getPlan(ctx.db, planId)");
  }

  test("two sequential delegates reuse one session", async () => {
    const ctx = setup(1);
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "pooled",
      goal: "g",
      steps: [delegate("d1"), delegate("d2", ["d1"])],
    });
    const finished = await runPlan(ctx, plan.id);
    expect(finished.status).toBe("done");
    expect(ctx.runtime.created).toBe(1);
    const reused = mustExistRow(
      rowOf<{
        n: number;
      }>(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.reused'").get()),
      "row",
    );
    expect(reused.n).toBe(1);
    const created = mustExistRow(
      rowOf<{
        n: number;
      }>(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.pool_created'").get()),
      "row",
    );
    expect(created.n).toBe(1);
  });

  test("with the pool disabled the child uses the parent session", async () => {
    const ctx = setup(0);
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "plain",
      goal: "g",
      steps: [delegate("d1")],
    });
    const finished = await runPlan(ctx, plan.id);
    expect(finished.status).toBe("done");
    expect(ctx.runtime.created).toBe(0);
    const child = mustExist(
      listPlans(ctx.db).find((p) => p.parent_plan_id === plan.id),
      "listPlans(ctx.db).find((p) => p.parent_plan_id ===",
    );
    expect(child.session_id).toBe(ctx.session.id);
  });

  test("a released session is returned to the pool", async () => {
    const ctx = setup(2);
    const pool = ctx.conductor.pool;
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.session.id,
      title: "pooled",
      goal: "g",
      steps: [delegate("d1")],
    });
    await runPlan(ctx, plan.id);
    expect(pool.size("execute")).toBe(1);
    expect(mustExist(getPlanSteps(ctx.db, plan.id)[0], "getPlanSteps(ctx.db, plan.id)[0]").status).toBe("done");
  });
});
