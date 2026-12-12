import { describe, expect, test } from "bun:test";
import { decideCompaction } from "#src/capabilities/compaction/index.ts";
import { Conductor } from "#src/engine/service.ts";
import type { FakeRuntime } from "#src/runtime/runtime.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist as mustExistRow } from "#src/shared/core.ts";
import { checkedRow, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

/**
 * The live T3 runtime exposes no contextUsage and no compact. These tests cover
 * that shape: compaction must still be able to fire from degradation signals,
 * and it must not call a runtime compact that does not exist.
 */
function withoutUsage(runtime: FakeRuntime): FakeRuntime {
  return new Proxy(runtime, {
    get(target, property, receiver) {
      if (property === "contextUsage" || property === "compact") return undefined;
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]): unknown => {
          const output: unknown = Reflect.apply(value, target, args);
          return output;
        };
      }
      return value;
    },
    has(target, property) {
      if (property === "contextUsage" || property === "compact") return false;
      return Reflect.has(target, property);
    },
  });
}

function setup(): { ctx: TestCtx; conductor: Conductor } {
  const ctx = makeCtx({ attach: true });
  const conductor = new Conductor({
    db: ctx.db,
    clock: ctx.clock,
    runtime: withoutUsage(ctx.runtime),
    ownerId: "daemon-a",
    workspaceRoot: ctx.root,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy },
      compaction: {
        ...DEFAULT_CONFIG.compaction,
        enabled: true,
        keepRecentItems: 2,
        proseTokens: 10,
      },
    },
  });
  const plan = conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "t3 compaction",
    goal: "compact without a usage source",
    steps: [{ key: "s1", title: "one", description: "d", acceptance: [] }],
  });
  conductor.submitPlan(plan.id);
  return { ctx, conductor };
}

function seedTape(ctx: TestCtx, conductor: Conductor): void {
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

function seedFailures(ctx: TestCtx): void {
  const step = mustExistRow(checkedRow(idRowSchema, ctx.db.query("SELECT id FROM steps LIMIT 1").get()), "row");
  if (!step) throw new Error("expected a step");
  const now = ctx.clock.now();
  for (let i = 0; i < 2; i++) {
    ctx.db
      .query(
        `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, ended_at, summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'failed', ?, ?, 'ECONNRESET: socket connection was closed', ?, ?)`,
      )
      .run(`run-t3-${i}`, step.id, ctx.sessionId, i + 1, now - 2000 + i, now - 1000 + i, now, now);
  }
}

function auditCount(ctx: TestCtx, action: string): number {
  return mustExistRow(
    checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM audit_log WHERE action = ?").get(action)),
    "row",
  ).n;
}

describe("compaction on a runtime without context usage", () => {
  test("an unknown fill with two failures compacts", () => {
    const decision = decideCompaction(
      {
        fillRatio: 0,
        projectedRatio: 0,
        fillUnknown: true,
        latencyFactor: 1,
        failuresLastHour: 2,
        resets: 2,
        repairs: 0,
        canaryFailed: false,
        minutesSinceLastCompaction: null,
      },
      DEFAULT_CONFIG.compaction,
    );
    expect(decision.compact).toBe(true);
    expect(decision.score).toBeGreaterThanOrEqual(DEFAULT_CONFIG.compaction.scoreThreshold);
  });

  test("a small context with no degradation still stays long", () => {
    const decision = decideCompaction(
      {
        fillRatio: 0.1,
        projectedRatio: 0.1,
        latencyFactor: 1,
        failuresLastHour: 0,
        resets: 0,
        repairs: 0,
        canaryFailed: false,
        minutesSinceLastCompaction: null,
      },
      DEFAULT_CONFIG.compaction,
    );
    expect(decision.compact).toBe(false);
  });

  test("two failures compact and audit even with no contextUsage and no compact", async () => {
    const { ctx, conductor } = setup();
    seedTape(ctx, conductor);
    seedFailures(ctx);
    await conductor.tick();
    expect(auditCount(ctx, "session.compacted")).toBe(1);
    expect(
      mustExistRow(
        checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM artifacts WHERE kind = 'compaction'").get()),
        "row",
      ).n,
    ).toBe(1);
    // No fill source means no context-pressure handoff, only the projection.
    expect(auditCount(ctx, "session.context_pressure")).toBe(0);
    // The runtime compact must not be called when the adapter has no compact.
    expect(ctx.runtime.compacts).toEqual([]);
    // The tape is never destroyed.
    expect(
      mustExistRow(checkedRow(countRowSchema, ctx.db.query("SELECT COUNT(*) AS n FROM events").get()), "row").n,
    ).toBe(6);
  });
});
