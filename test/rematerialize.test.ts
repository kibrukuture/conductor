import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist, mustExist as mustExistRow } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";
import { standInCompliantCheck } from "#test/conductor-fixture.ts";

interface Ctx {
  db: ReturnType<typeof openDatabase>;
  clock: FixedClock;
  runtime: FakeRuntime;
  conductor: Conductor;
  sessionId: string;
  planId: string;
}

async function setup(options: { live?: boolean } = {}): Promise<Ctx> {
  await Promise.resolve();
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-remat-"));
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    checkTarget: standInCompliantCheck,
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "r", rootPath: root }),
    "conductor.registerWorkspace({ name:  r , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "needs a chat",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  conductor.submitPlan(plan.id);
  if (!options.live) runtime.deleteSession("rt-1");
  return { db, clock, runtime, conductor, sessionId: session.id, planId: plan.id };
}

describe("session re-materialization", () => {
  test("a lost session is replaced and the plan stays active", async () => {
    const ctx = await setup();
    const report = await ctx.conductor.recover();
    expect(report).toBeDefined();
    const session = mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)");
    expect(session.runtime_session_id).not.toBe("rt-1");
    expect(session.runtime_session_id).toStartWith("fake-session-");
    expect(mustExist(getPlan(ctx.db, ctx.planId), "getPlan(ctx.db, ctx.planId)").status).toBe("active");
    const audit = checkedRows(
      z.object({ action: z.string() }),
      ctx.db.query("SELECT action FROM audit_log WHERE action = 'session.rematerialized'").all(),
    );
    expect(audit.length).toBe(1);
    // The lease moved to the new session and is owned by this daemon.
    const lease = mustExistRow(
      checkedRow(
        z.object({ owner_id: z.string() }),
        ctx.db.query("SELECT owner_id FROM leases WHERE session_id = ? AND released_at IS NULL").get(ctx.sessionId),
      ),
      "row",
    );
    expect(lease.owner_id).toBe("daemon-a");
  });

  test("a runtime that cannot create a session yet is tried again, without stopping the tick", async () => {
    const ctx = await setup();
    const createSession = ctx.runtime.createSession.bind(ctx.runtime);
    let isDown = true;
    ctx.runtime.createSession = (workspace, seed) =>
      isDown ? Promise.reject(new Error("connection refused")) : createSession(workspace, seed);

    await ctx.conductor.tick();
    const failed = ctx.db.query("SELECT 1 FROM audit_log WHERE action = 'session.rematerialize_failed'").all();
    expect(failed.length).toBe(1);

    isDown = false;
    for (let index = 0; index < 20 && getPlan(ctx.db, ctx.planId)?.status !== "done"; index += 1) {
      ctx.clock.advance(5 * 60_000);
      await ctx.conductor.tick();
    }
    expect(getSession(ctx.db, ctx.sessionId)?.runtime_session_id).toStartWith("fake-session-");
    expect(getPlan(ctx.db, ctx.planId)?.status).toBe("done");
    expect(getPlanSteps(ctx.db, ctx.planId)[0]?.attempt_count).toBe(1);
  });

  test("live: a session that still exists is never replaced", async () => {
    const ctx = await setup({ live: true });
    const before = mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").runtime_session_id;
    await ctx.conductor.recover();
    expect(mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").runtime_session_id).toBe(
      before,
    );
    expect(mustExist(getPlan(ctx.db, ctx.planId), "getPlan(ctx.db, ctx.planId)").status).toBe("active");
  });
});
