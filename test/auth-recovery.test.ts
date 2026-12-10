import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, FixedClock, mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonRecord } from "#test/helpers.ts";

function setup(runtime: FakeRuntime) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-auth-"));
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, seatAllocation: false, graphAdmission: false } },
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "a", rootPath: root }),
    "conductor.registerWorkspace({ name:  a , rootPath:",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "auth",
    goal: "g",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [], maxAttempts: 3 }],
  });
  return { db, conductor, plan, session };
}

class ReauthFails extends FakeRuntime {
  override async sendPrompt(): Promise<never> {
    await Promise.resolve();
    throw new ConductorError("approval_required", "MCP failed: 401", { reauth: true }, false);
  }
}

class TransientFails extends FakeRuntime {
  override async sendPrompt(): Promise<never> {
    await Promise.resolve();
    throw new ConductorError("internal", "temporary", {}, true);
  }
}

describe("auth recovery", () => {
  test("a 401 blocks once and asks the owner to re-login", async () => {
    const runtime = new ReauthFails();
    runtime.addSession("rt-1", "ws");
    const ctx = setup(runtime);
    const submitted = ctx.conductor.submitPlan(ctx.plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    const step = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]");
    expect(step.status).toBe("blocked");
    expect(step.attempt_count).toBe(1);
    const audit = mustExistRow(
      rowOf<{
        n: number;
      }>(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.reauth_required'").get()),
      "row",
    );
    expect(audit.n).toBe(1);
    const pending = listApprovals(ctx.db, "pending");
    expect(pending.length).toBe(1);
    expect(jsonRecord(mustExist(pending[0], "pending[0]").payload_json)["reauth"]).toBe(true);
  });

  test("a rejected credential reauthorizes itself and recovers the plan", async () => {
    const runtime = new ReauthFails();
    runtime.addSession("rt-1", "ws");
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-reauth-"));
    let captured = "";
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      config: {
        ...DEFAULT_CONFIG,
        policy: { ...DEFAULT_CONFIG.policy, seatAllocation: false, graphAdmission: false },
        auth: { autoReauth: true, reauthTimeoutMs: 1000, healthIntervalMs: 60_000, maxBackoffMs: 300_000 },
        runtime: { id: "t3code", t3code: { enabled: true, mcpUrl: "http://127.0.0.1:1/mcp" } },
      },
      reauthOAuth: (capture) => ({
        login: async () => {
          await Promise.resolve();
          captured = "http://consent.example/authorize";
          capture(captured);
          return { accessToken: "x", tokenType: "Bearer" };
        },
        load: () => null,
        save: () => {},
      }),
      reauthMintCode: () => ({ code: "TEST", expiresAt: "t" }),
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "r", rootPath: root }),
      "conductor.registerWorkspace({ name:  r , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "g",
      steps: [{ key: "s1", title: "one", description: "d", acceptance: [], maxAttempts: 1 }],
    });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await conductor.tick();
    for (
      let i = 0;
      i < 100 && mustExist(getPlanSteps(db, plan.id)[0], "getPlanSteps(db, plan.id)[0]").status !== "ready";
      i++
    )
      await new Promise((r) => setTimeout(r, 10));
    expect(captured).toContain("consent.example");
    expect(mustExist(getPlanSteps(db, plan.id)[0], "getPlanSteps(db, plan.id)[0]").status).toBe("ready");
    expect(mustExist(getPlan(db, plan.id), "getPlan(db, plan.id)").status).toBe("active");
  });

  test("a callback timeout returns without starting a second login", async () => {
    const runtime = new FakeRuntime();
    runtime.addSession("rt-1", "ws");
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-reauth-timeout-"));
    let logins = 0;
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      config: {
        ...DEFAULT_CONFIG,
        auth: { autoReauth: true, reauthTimeoutMs: 30, healthIntervalMs: 60_000, maxBackoffMs: 300_000 },
        runtime: { id: "t3code", t3code: { enabled: true, mcpUrl: "http://127.0.0.1:1/mcp" } },
      },
      reauthOAuth: (capture) => {
        logins++;
        return {
          login: async () => {
            capture("http://consent.example/authorize");
            return new Promise<never>(() => {});
          },
          load: () => null,
          save: () => {},
        };
      },
      reauthMintCode: () => ({ code: "T", expiresAt: "t" }),
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "r", rootPath: root }),
      "conductor.registerWorkspace({ name:  r , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    expect(await conductor.autoReauthorize(session.id)).toBe(false);
    // A second request joins the running login instead of starting another.
    expect(await conductor.autoReauthorize(session.id)).toBe(false);
    expect(logins).toBe(1);
  });

  test("a transient dispatch error still repairs instead of blocking", async () => {
    const runtime = new TransientFails();
    runtime.addSession("rt-1", "ws");
    const ctx = setup(runtime);
    const submitted = ctx.conductor.submitPlan(ctx.plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await ctx.conductor.tick();
    expect(mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]").status).toBe(
      "repairing",
    );
    expect(listApprovals(ctx.db, "pending").length).toBe(0);
  });
});
