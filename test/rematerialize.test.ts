import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

interface Ctx {
  db: ReturnType<typeof openDatabase>;
  clock: FixedClock;
  runtime: FakeRuntime;
  conductor: Conductor;
  sessionId: string;
  planId: string;
}

async function setup(options: {
  rematerialize: boolean; live?: boolean }): Promise<Ctx> {
  await Promise.resolve();
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-remat-"));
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
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, rematerializeSession: options.rematerialize },
    },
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
  if (!options.live) runtime.removeSession("rt-1");
  return { db, clock, runtime, conductor, sessionId: session.id, planId: plan.id };
}

describe("session re-materialization", () => {
  test("enabled: a lost session is replaced and the plan stays active", async () => {
    const ctx = await setup({ rematerialize: true });
    const report = await ctx.conductor.recover();
    expect(report).toBeDefined();
    const session = mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)");
    expect(session.runtime_session_id).not.toBe("rt-1");
    expect(session.runtime_session_id).toStartWith("fake-session-");
    expect(mustExist(getPlan(ctx.db, ctx.planId), "getPlan(ctx.db, ctx.planId)").status).toBe("active");
    const audit = rowsOf<{
      action: string;
    }>(ctx.db.query("SELECT action FROM audit_log WHERE action = 'session.rematerialized'").all());
    expect(audit.length).toBe(1);
    // The lease moved to the new session and is owned by this daemon.
    const lease = mustExistRow(
      rowOf<{ owner_id: string }>(
        ctx.db.query("SELECT owner_id FROM leases WHERE session_id = ? AND released_at IS NULL").get(ctx.sessionId),
      ),
      "row",
    );
    expect(lease.owner_id).toBe("daemon-a");
  });

  test("disabled: a lost session pauses the plan with a reason", async () => {
    const ctx = await setup({ rematerialize: false });
    await ctx.conductor.recover();
    const plan = mustExist(getPlan(ctx.db, ctx.planId), "getPlan(ctx.db, ctx.planId)");
    expect(plan.status).toBe("paused");
    expect(mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").runtime_session_id).toBe(
      "rt-1",
    );
    const audit = mustExistRow(
      rowOf<{
        after_json: string;
      }>(ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'plan.paused'").get()),
      "row",
    );
    expect(audit.after_json).toContain("runtime session lost");
  });

  test("live: a session that still exists is never replaced", async () => {
    const ctx = await setup({ rematerialize: true, live: true });
    const before = mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").runtime_session_id;
    await ctx.conductor.recover();
    expect(mustExist(getSession(ctx.db, ctx.sessionId), "getSession(ctx.db, ctx.sessionId)").runtime_session_id).toBe(
      before,
    );
    expect(mustExist(getPlan(ctx.db, ctx.planId), "getPlan(ctx.db, ctx.planId)").status).toBe("active");
  });
});
