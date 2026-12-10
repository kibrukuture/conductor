import { describe, expect, test } from "bun:test";
import { expectedCanary } from "#src/capabilities/compaction/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, mustExist as mustExistRow, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { jsonRecord, listIn, makeCtx, type TestCtx } from "#test/helpers.ts";

function setup() {
  const ctx = makeCtx({ attach: true });
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: ctx.runtime,
    ownerId: "daemon-a",
    workspaceRoot: ctx.root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, seatAllocation: false, graphAdmission: false },
      compaction: { ...DEFAULT_CONFIG.compaction, enabled: true, pressureRatio: 0.8, keepRecentItems: 2 },
    },
  });
  const plan = conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "canary loop",
    goal: "keep the parser honest",
    steps: [{ key: "s1", title: "fix it", description: "d", acceptance: [{ kind: "command", command: "true" }] }],
  });
  const submitted = conductor.submitPlan(plan.id);
  return { ctx, conductor, plan, submitted };
}

async function seed(ctx: TestCtx, conductor: Conductor): Promise<void> {
  await Promise.resolve();
  for (let n = 0; n < 6; n++) {
    conductor.ingestRuntimeEvent({
      source: "opencode",
      sourceEventId: `e${n}`,
      type: "turn_completed",
      payload: { sessionId: "rt-1", summary: `turn ${n} ${"x".repeat(3000)}` },
      receivedAt: ctx.clock.now() + n,
    });
  }
}

const correctReply = (expected: ReturnType<typeof expectedCanary>) =>
  [
    `Goal: ${expected.goal}`,
    `Current step: ${expected.stepKey}`,
    `Acceptance: ${expected.acceptance}`,
    `Next: ${expected.nextAction}`,
  ].join("\n");

describe("canary loop", () => {
  test("a compaction arms the canary and the next prompt asks for it", async () => {
    const { ctx, conductor, plan, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seed(ctx, conductor);
    const expected = expectedCanary(ctx.db, plan.id);
    ctx.runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: correctReply(expected) } }]);
    await conductor.tick();
    const session = mustExistRow(
      rowOf<{
        canary_pending_at: number | null;
        canary_expected_json: string | null;
      }>(ctx.db.query("SELECT canary_pending_at, canary_expected_json FROM sessions LIMIT 1").get()),
      "row",
    );
    // Armed, then the dispatch in the same tick included it.
    expect(JSON.parse(mustExist(session.canary_expected_json, "session.canary_expected_json"))).toEqual(expected);
    const prompts = rowsOf<{ prompt_hash: string }>(ctx.db.query("SELECT prompt_hash FROM attempts").all());
    expect(prompts.length).toBeGreaterThan(0);
  });

  test("a correct canary reply passes and is recorded", async () => {
    const { ctx, conductor, plan, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seed(ctx, conductor);
    const expected = expectedCanary(ctx.db, plan.id);
    ctx.runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: correctReply(expected) } }]);
    await conductor.tick(); // compacts and dispatches with the canary
    await conductor.tick(); // the turn completes and is checked
    const actions = rowsOf<{
      action: string;
    }>(ctx.db.query("SELECT action FROM audit_log WHERE action LIKE 'session.canary%'").all()).map((row) => row.action);
    expect(actions).toContain("session.canary_passed");
    expect(actions).not.toContain("session.canary_failed");
  });

  test("a wrong canary reply fails and re-injects the handoff", async () => {
    const { ctx, conductor, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seed(ctx, conductor);
    ctx.runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
    ctx.runtime.scriptSession("rt-1", [
      {
        outcome: "ok",
        payload: { summary: "Goal: something else\nCurrent step: zzz\nAcceptance: npm publish\nNext: deploy" },
      },
    ]);
    await conductor.tick();
    await conductor.tick();
    const failed = mustExistRow(
      rowOf<{
        after_json: string;
      }>(ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'session.canary_failed'").get()),
      "row",
    );
    expect(failed).not.toBeNull();
    expect(listIn(jsonRecord(failed.after_json), "wrongSections").length).toBeGreaterThan(0);
    // The re-injected handoff flag is consumed by the dispatch in the same
    // tick, so the audit is the durable proof that it was re-armed.
    const session = mustExistRow(
      rowOf<{
        canary_pending_at: number | null;
      }>(ctx.db.query("SELECT canary_pending_at FROM sessions LIMIT 1").get()),
      "row",
    );
    expect(session.canary_pending_at).toBeNull();
  });

  test("the outcome is recorded for tuning", async () => {
    const { ctx, conductor, plan, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seed(ctx, conductor);
    const expected = expectedCanary(ctx.db, plan.id);
    ctx.runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
    ctx.runtime.scriptSession("rt-1", [{ outcome: "ok", payload: { summary: correctReply(expected) } }]);
    await conductor.tick();
    await conductor.tick();
    const outcome = mustExistRow(
      rowOf<{
        after_json: string;
      }>(ctx.db.query("SELECT after_json FROM audit_log WHERE action = 'session.compaction_outcome'").get()),
      "row",
    );
    const parsed = jsonRecord(outcome.after_json);
    expect(parsed["canaryPassed"]).toBe(true);
    expect("runDurationMs" in parsed).toBe(true);
  });
});
