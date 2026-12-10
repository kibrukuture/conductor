import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan, getPlanSteps } from "#src/capabilities/plans/index.ts";
import { getSession } from "#src/capabilities/sessions/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime, type RuntimeAdapter } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { loadTape, saveTape, TapeRecorder, TapeReplayer } from "#src/telemetry/replay.ts";
import { rejectionOf, THREE_STEPS } from "#test/helpers.ts";

const PLAIN_STEPS = THREE_STEPS.map((step) => ({ ...step, acceptance: [] }));

function drive(runtime: RuntimeAdapter, runtimeId = runtime.id, fixedSessionId?: string) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const conductor = new Conductor({
    db,
    clock,
    runtime,
    config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy, seatAllocation: false, graphAdmission: false } },
    ownerId: "replay",
    workspaceRoot: "/tmp",
  });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "r", rootPath: "/tmp" }),
    "conductor.registerWorkspace({ name:  r , rootPath:",
  );
  // Replay keeps the recorded conductor session id so recorded event payloads
  // still resolve to the replayed run.
  let session: ReturnType<typeof getSession>;
  if (fixedSessionId) {
    db.query(
      "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at) VALUES (?, ?, ?, 'rt-1', 'auto', 0, 0)",
    ).run(fixedSessionId, workspace.id, runtimeId);
    session = mustExist(getSession(db, fixedSessionId), "getSession(db, fixedSessionId)");
  } else {
    session = conductor.ensureSession({ workspaceId: workspace.id, runtime: runtimeId, runtimeSessionId: "rt-1" });
  }
  conductor.attachSession(session.id, "tester");
  return { db, clock, conductor, session, workspace };
}

async function runToEnd(ctx: ReturnType<typeof drive>, steps: typeof PLAIN_STEPS, planId?: string) {
  const plan =
    planId === undefined
      ? ctx.conductor.createPlan({ sessionId: ctx.session.id, title: "replay plan", goal: "g", steps })
      : { id: planId };
  if (planId === undefined) {
    const submitted = ctx.conductor.submitPlan(plan.id);
    await ctx.conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
  }
  for (let i = 0; i < 20; i++) {
    const status = mustExist(getPlan(ctx.db, plan.id), "getPlan(ctx.db, plan.id)").status;
    if (status === "done" || status === "blocked") break;
    await ctx.conductor.tick();
  }
  return plan.id;
}

describe("deterministic replay", () => {
  test("a recorded plan replays to the same final state in a fresh database", async () => {
    const inner = new FakeRuntime();
    inner.addSession("rt-1", "ws");
    const recorder = new TapeRecorder(inner);
    const recorded = drive(recorder);
    const planId = await runToEnd(recorded, PLAIN_STEPS);
    const recordedStatus = mustExist(getPlan(recorded.db, planId), "getPlan(recorded.db, planId)").status;
    const recordedSteps = getPlanSteps(recorded.db, planId).map((s) => `${s.key}:${s.status}`);
    expect(recordedStatus).toBe("done");
    expect(recorder.entries.length).toBe(3);

    const dir = mkdtempSync(join(tmpdir(), "conductor-tape-"));
    const path = join(dir, "tape.json");
    saveTape(recorder.entries, path);
    const tape = loadTape(path);

    const replayer = new TapeReplayer(tape, { id: recorder.id });
    const replayed = drive(replayer, recorder.id, recorded.session.id);
    const replayPlanId = await runToEnd(replayed, PLAIN_STEPS);
    expect(mustExist(getPlan(replayed.db, replayPlanId), "getPlan(replayed.db, replayPlanId)").status).toBe(
      recordedStatus,
    );
    expect(getPlanSteps(replayed.db, replayPlanId).map((s) => `${s.key}:${s.status}`)).toEqual(recordedSteps);
    expect(replayer.remaining).toBe(0);
  });

  test("a changed prompt fails loudly", async () => {
    const inner = new FakeRuntime();
    inner.addSession("rt-1", "ws");
    const recorder = new TapeRecorder(inner);
    const ctx = drive(recorder);
    const planId = await runToEnd(ctx, PLAIN_STEPS);
    expect(mustExist(getPlan(ctx.db, planId), "getPlan(ctx.db, planId)").status).toBe("done");

    const replayer = new TapeReplayer(recorder.entries);
    const failure = await rejectionOf(
      replayer.sendPrompt("rt-1", "a completely different prompt", { idempotencyKey: "k" }),
    );
    expect(failure).toMatchObject({ code: "conflict" });
  });

  test("an exhausted tape is a conflict, not a silent stall", async () => {
    const replayer = new TapeReplayer([]);
    const failure = await rejectionOf(replayer.sendPrompt("rt-1", "anything", { idempotencyKey: "k" }));
    expect(failure).toMatchObject({
      code: "conflict",
    });
  });
});
