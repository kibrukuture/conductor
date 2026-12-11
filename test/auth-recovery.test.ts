import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { ConductorError, FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonRecord, standInCompliantCheck } from "#test/helpers.ts";

function setup(runtime: FakeRuntime) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-auth-"));
  const conductor = new Conductor({
    checkTarget: standInCompliantCheck,
    db,
    clock,
    runtime,
    ownerId: "daemon-a",
    workspaceRoot: root,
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
  return { db, clock, conductor, plan, session };
}

/** Refuses every prompt with the given error until the owner fixes the cause. */
class RefusingRuntime extends FakeRuntime {
  isRefusing = true;
  private readonly refusal: ConductorError;

  constructor(refusal: ConductorError) {
    super();
    this.refusal = refusal;
  }

  override sendPrompt(...input: Parameters<FakeRuntime["sendPrompt"]>): ReturnType<FakeRuntime["sendPrompt"]> {
    return this.isRefusing ? Promise.reject(this.refusal) : super.sendPrompt(...input);
  }
}

const LOGIN_EXPIRED = new ConductorError("approval_required", "MCP failed: 401", { reauth: true }, false);
const BAD_REQUEST = new ConductorError("internal", "MCP failed: 400", { status: 400 }, false);

class TransientFails extends FakeRuntime {
  override async sendPrompt(): Promise<never> {
    await Promise.resolve();
    throw new ConductorError("internal", "temporary", {}, true);
  }
}

describe("auth recovery", () => {
  test.each([
    ["an expired login", LOGIN_EXPIRED, 1],
    ["a refused prompt", BAD_REQUEST, 0],
  ])(
    "%s costs no attempt, never blocks, and the plan goes on once it is fixed",
    async (_name, refusal, noticeCount) => {
      const runtime = new RefusingRuntime(refusal);
      runtime.addSession("rt-1", "ws");
      const ctx = setup(runtime);
      ctx.conductor.submitPlan(ctx.plan.id);
      for (let index = 0; index < 12; index += 1) {
        await ctx.conductor.tick();
        const step = mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "step");
        expect(step.status).toBe("ready");
        expect(step.attempt_count).toBe(0);
        ctx.clock.advance(10 * 60_000);
      }
      // The owner is told once, not once per retry, and nothing waits on the answer.
      const pending = listApprovals(ctx.db, "pending");
      expect(pending.length).toBe(noticeCount);
      if (pending[0]) expect(jsonRecord(pending[0].payload_json)["reauth"]).toBe(true);

      // Fixed outside Conductor, for example by a login in another terminal.
      runtime.isRefusing = false;
      for (let index = 0; index < 12 && getPlan(ctx.db, ctx.plan.id)?.status !== "done"; index += 1) {
        await ctx.conductor.tick();
        ctx.clock.advance(10 * 60_000);
      }
      expect(getPlan(ctx.db, ctx.plan.id)?.status).toBe("done");
    },
  );

  test("a rejected credential reauthorizes itself and recovers the plan", async () => {
    const runtime = new RefusingRuntime(LOGIN_EXPIRED);
    runtime.addSession("rt-1", "ws");
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-reauth-"));
    let captured = "";
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      config: {
        ...DEFAULT_CONFIG,
        auth: { autoReauth: true, reauthTimeoutMs: 1000, healthIntervalMs: 60_000, maxBackoffMs: 300_000 },
        runtime: { id: "t3code", t3code: { enabled: true, mcpUrl: "http://127.0.0.1:1/mcp" } },
      },
      reauthOAuth: (capture) => ({
        login: async () => {
          await Promise.resolve();
          captured = "http://consent.example/authorize";
          capture(captured);
          runtime.isRefusing = false;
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
    conductor.submitPlan(plan.id);
    await conductor.tick();
    for (let index = 0; index < 20 && getPlan(db, plan.id)?.status !== "done"; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      clock.advance(5 * 60_000);
      await conductor.tick();
    }
    expect(captured).toContain("consent.example");
    expect(getPlan(db, plan.id)?.status).toBe("done");
  });

  test("a callback timeout returns without starting a second login", async () => {
    const runtime = new FakeRuntime();
    runtime.addSession("rt-1", "ws");
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-reauth-timeout-"));
    let logins = 0;
    const conductor = new Conductor({
      checkTarget: standInCompliantCheck,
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
    // With no answer, the next automatic login waits; it opens a browser tab.
    clock.advance(30 * 60_000);
    expect(await conductor.autoReauthorize(session.id)).toBe(false);
    expect(logins).toBe(1);
  });

  test("a transient dispatch error still repairs instead of blocking", async () => {
    const runtime = new TransientFails();
    runtime.addSession("rt-1", "ws");
    const ctx = setup(runtime);
    ctx.conductor.submitPlan(ctx.plan.id);
    await ctx.conductor.tick();
    expect(mustExist(getPlanSteps(ctx.db, ctx.plan.id)[0], "getPlanSteps(ctx.db, ctx.plan.id)[0]").status).toBe(
      "repairing",
    );
    expect(listApprovals(ctx.db, "pending").length).toBe(0);
  });
});
