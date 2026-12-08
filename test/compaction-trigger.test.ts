import { describe, expect, test } from "bun:test";
import { Conductor } from "#src/engine/service.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, mustExist as mustExistRow, row as rowOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

function setup(compaction: Partial<ConductorConfig["compaction"]> = {}) {
  const ctx = makeCtx({ attach: true });
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: ctx.runtime,
    ownerId: "daemon-a",
    workspaceRoot: ctx.root,
    config: {
      ...DEFAULT_CONFIG,
      compaction: {
        ...DEFAULT_CONFIG.compaction,
        enabled: true,
        pressureRatio: 0.8,
        keepRecentItems: 2,
        ...compaction,
      },
    },
  });
  const plan = conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "pressure plan",
    goal: "survive compaction",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  const submitted = conductor.submitPlan(plan.id);
  return { ctx, conductor, plan, submitted };
}

function compactedAudits(ctx: TestCtx): number {
  return mustExistRow(
    rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.compacted'").get()),
    "row",
  ).n;
}

async function seedTape(ctx: TestCtx, conductor: Conductor): Promise<void> {
  await Promise.resolve();
  for (let n = 0; n < 6; n++) {
    conductor.ingestRuntimeEvent({
      source: "opencode",
      sourceEventId: `e${n}`,
      type: "turn_completed",
      payload: { sessionId: "rt-1", summary: `turn ${n} touched src/file${n}.ts ${"x".repeat(3000)}` },
      receivedAt: ctx.clock.now() + n,
    });
  }
}

describe("compaction trigger", () => {
  test("pressure at a boundary compacts, audits, stores the artifact and flags a handoff", async () => {
    const { ctx, conductor, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seedTape(ctx, conductor);
    ctx.runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
    await conductor.tick();
    expect(compactedAudits(ctx)).toBe(1);
    // The handoff flag is set and then consumed by the dispatch in the same
    // tick, so the audit entries are the durable evidence.
    const pressure = mustExistRow(
      rowOf<{
        n: number;
      }>(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.context_pressure'").get()),
      "row",
    );
    expect(pressure.n).toBe(1);
    const artifact = mustExistRow(
      rowOf<{
        kind: string;
        sha256: string;
      }>(ctx.db.query("SELECT kind, sha256 FROM artifacts WHERE kind = 'compaction'").get()),
      "row",
    );
    expect(artifact.sha256.length).toBe(64);
    // The runtime's own compact command is invoked after the projection.
    expect(ctx.runtime.compacts).toContain("rt-1");
    // The original tape is intact.
    expect(mustExistRow(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM events").get()), "row").n).toBe(6);
  });

  test("it does not compact twice in a row (cooldown)", async () => {
    const { ctx, conductor, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seedTape(ctx, conductor);
    ctx.runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
    await conductor.tick();
    expect(compactedAudits(ctx)).toBe(1);
    await conductor.tick();
    expect(compactedAudits(ctx)).toBe(1);
  });

  test("an active run refuses compaction", async () => {
    const { ctx, conductor, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seedTape(ctx, conductor);
    await conductor.dispatchReadySteps(); // a run is now running
    ctx.runtime.setContextUsage("rt-1", { tokens: 990, limit: 1000 });
    await conductor.tick();
    expect(compactedAudits(ctx)).toBe(0);
  });

  test("low pressure does nothing", async () => {
    const { ctx, conductor, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seedTape(ctx, conductor);
    ctx.runtime.setContextUsage("rt-1", { tokens: 100, limit: 1000 });
    await conductor.tick();
    expect(compactedAudits(ctx)).toBe(0);
    expect(mustExistRow(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM artifacts").get()), "row").n).toBe(
      0,
    );
  });

  test("a projection with nothing to gain is a no-op", async () => {
    const { ctx, conductor, submitted } = setup();
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    // No tape at all: there is nothing to project.
    ctx.runtime.setContextUsage("rt-1", { tokens: 990, limit: 1000 });
    await conductor.tick();
    expect(compactedAudits(ctx)).toBe(0);
    expect(mustExistRow(rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM artifacts").get()), "row").n).toBe(
      0,
    );
    expect(ctx.runtime.compacts).toEqual([]);
  });

  test("compaction disabled means pressure only flags a handoff", async () => {
    const { ctx, conductor, submitted } = setup({ enabled: false });
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await seedTape(ctx, conductor);
    ctx.runtime.setContextUsage("rt-1", { tokens: 900, limit: 1000 });
    await conductor.tick();
    expect(compactedAudits(ctx)).toBe(0);
    const pressure = mustExistRow(
      rowOf<{
        n: number;
      }>(ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'session.context_pressure'").get()),
      "row",
    );
    expect(pressure.n).toBe(1);
  });
});
