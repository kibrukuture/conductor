import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { ConductorError, FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { standInCompliantCheck } from "#test/conductor-fixture.ts";

function setup(runtime: FakeRuntime) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const root = mkdtempSync(join(tmpdir(), "conductor-refusal-"));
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

const BAD_REQUEST = new ConductorError("internal", "prompt refused", undefined, false);

class TransientFails extends FakeRuntime {
  override async sendPrompt(): Promise<never> {
    await Promise.resolve();
    throw new ConductorError("internal", "temporary", {}, true);
  }
}

describe("a runtime that refuses", () => {
  test("a refused prompt costs no attempt, never blocks, and the plan goes on once it is fixed", async () => {
    const runtime = new RefusingRuntime(BAD_REQUEST);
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
    expect(listApprovals(ctx.db, "pending").length).toBe(0);

    // Fixed outside Conductor.
    runtime.isRefusing = false;
    for (let index = 0; index < 12 && getPlan(ctx.db, ctx.plan.id)?.status !== "done"; index += 1) {
      await ctx.conductor.tick();
      ctx.clock.advance(10 * 60_000);
    }
    expect(getPlan(ctx.db, ctx.plan.id)?.status).toBe("done");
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
