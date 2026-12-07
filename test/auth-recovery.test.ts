import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConductorError, FixedClock } from "../src/core";
import { openDatabase } from "../src/db";
import { getPlanSteps, listApprovals } from "../src/domain";
import { FakeRuntime } from "../src/runtime";
import { Conductor } from "../src/service";

function setup(runtime: FakeRuntime) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-auth-"));
  const conductor = new Conductor({ db, clock, runtime, ownerId: "daemon-a", workspaceRoot: root });
  const workspace = conductor.registerWorkspace({ name: "a", rootPath: root })!;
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
    throw new ConductorError("approval_required", "MCP failed: 401", { reauth: true }, false);
  }
}

class TransientFails extends FakeRuntime {
  override async sendPrompt(): Promise<never> {
    throw new ConductorError("internal", "temporary", {}, true);
  }
}

describe("auth recovery", () => {
  test("a 401 blocks once and asks the owner to re-login", async () => {
    const runtime = new ReauthFails();
    runtime.addSession("rt-1", "ws");
    const ctx = setup(runtime);
    const submitted = ctx.conductor.submitPlan(ctx.plan.id);
    await ctx.conductor.decide(submitted.approval!.id, "approved", "tester");
    await ctx.conductor.tick();
    const step = getPlanSteps(ctx.db, ctx.plan.id)[0]!;
    expect(step.status).toBe("blocked");
    expect(step.attempt_count).toBe(1);
    const audit = ctx.db
      .query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.reauth_required'")
      .get() as {
      n: number;
    };
    expect(audit.n).toBe(1);
    const pending = listApprovals(ctx.db, "pending");
    expect(pending.length).toBe(1);
    expect(JSON.parse(pending[0]!.payload_json).reauth).toBe(true);
  });

  test("a transient dispatch error still repairs instead of blocking", async () => {
    const runtime = new TransientFails();
    runtime.addSession("rt-1", "ws");
    const ctx = setup(runtime);
    const submitted = ctx.conductor.submitPlan(ctx.plan.id);
    await ctx.conductor.decide(submitted.approval!.id, "approved", "tester");
    await ctx.conductor.tick();
    expect(getPlanSteps(ctx.db, ctx.plan.id)[0]!.status).toBe("repairing");
    expect(listApprovals(ctx.db, "pending").length).toBe(0);
  });
});
