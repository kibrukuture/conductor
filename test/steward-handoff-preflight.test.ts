import { describe, expect, test } from "bun:test";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { advanceStewardState } from "#src/capabilities/steward/application/advance.ts";
import { handoffDecisionInput, preflightHandoff } from "#src/capabilities/steward/application/handoff-preflight.ts";
import {
  acquireStewardLease,
  readStewardState,
  releaseStewardLease,
} from "#src/capabilities/steward/application/state.ts";
import type { LandedPorts } from "#src/capabilities/steward/domain/landed.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

const STEP = {
  key: "s1",
  title: "one",
  description: "one",
  acceptance: [{ kind: "command" as const, command: "true" }],
};

function advanceCtx(): TestCtx {
  return makeCtx({
    attach: true,
    config: {
      ...DEFAULT_CONFIG,
      policy: { ...DEFAULT_CONFIG.policy, autoAcceptPlans: true, repoGateCommand: "true" },
    },
  });
}

function fakePorts(): LandedPorts {
  return {
    localBranchExists: () => false,
    originBranchExists: () => false,
    isAncestor: () => true,
    findOpenPr: () => Promise.resolve(null),
    findMergedPr: () => Promise.resolve(null),
  };
}

function createPlan(ctx: TestCtx, title: string) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title,
    goal: "goal",
    steps: [STEP],
  });
}

function decisions(ctx: TestCtx): string[] {
  return rowsOf<{ action: string }>(
    ctx.db.query("SELECT action FROM steward_decisions ORDER BY created_at, rowid").all(),
  ).map((row) => row.action);
}

function activePlanIds(ctx: TestCtx): string[] {
  return rowsOf<{ id: string }>(ctx.db.query("SELECT id FROM plans WHERE status = 'active'").all()).map(
    (row) => row.id,
  );
}

function decisionCount(ctx: TestCtx): number {
  return rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM steward_decisions").get())?.n ?? 0;
}

/** Simulates another owner taking the fence after the lease was read. */
function forceStaleStateRead(ctx: TestCtx): void {
  const originalQuery = ctx.db.query.bind(ctx.db) as unknown as (sql: string) => {
    get: (...params: unknown[]) => unknown;
  };
  let stateRead = 0;
  const database = ctx.db as unknown as { query: (sql: string) => unknown };
  database.query = (sql: string) => {
    const statement = originalQuery(sql);
    if (!sql.includes("FROM steward_state")) return statement;
    return {
      get: (param: unknown) => {
        stateRead += 1;
        const rowValue = statement.get(param);
        // Read 4 is the preflight; 1 is the lease read, 2 the acquire and 3 the view.
        if (stateRead === 4 && rowValue !== null && typeof rowValue === "object") {
          return { ...(rowValue as Record<string, unknown>), fencing_token: 99 };
        }
        return rowValue;
      },
    };
  };
}

describe("the Steward handoff preflight", () => {
  test("an old token leaves the draft and writes no decision", () => {
    const ctx = advanceCtx();
    const draft = createPlan(ctx, "draft");
    const now = ctx.clock.now();
    acquireStewardLease(ctx.db, ctx.workspaceId, "first-owner", now, 60_000);
    releaseStewardLease(ctx.db, ctx.workspaceId, "first-owner", now + 1);
    const secondState = acquireStewardLease(ctx.db, ctx.workspaceId, "second-owner", now + 2, 60_000);
    expect(secondState?.fencingToken).toBe(2);

    const preflight = preflightHandoff(ctx.db, ctx.workspaceId, 1, handoffDecisionInput(draft.id), now + 3);

    expect(preflight.kind).toBe("stale");
    expect(decisionCount(ctx)).toBe(0);
    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
  });

  test("a fencing takeover after the lease stops the advance and leaves the draft", async () => {
    const ctx = advanceCtx();
    const draft = createPlan(ctx, "draft");
    forceStaleStateRead(ctx);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(getPlan(ctx.db, draft.id)?.status).toBe("draft");
    expect(decisionCount(ctx)).toBe(0);
    expect(decisions(ctx)).not.toContain("refused");
  });

  test("a first key proceeds and the same key is already done", async () => {
    const ctx = advanceCtx();
    const draft = createPlan(ctx, "draft");
    const handoffInput = handoffDecisionInput(draft.id);

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);

    const state = readStewardState(ctx.db, ctx.workspaceId);
    expect(state).not.toBeNull();
    if (!state) return;
    const preflight = preflightHandoff(ctx.db, ctx.workspaceId, state.fencingToken, handoffInput, ctx.clock.now());

    expect(preflight.kind).toBe("already_done");
    if (preflight.kind !== "already_done") return;
    expect(preflight.decision.action).toBe("handoff");
    expect(preflight.decision.chosenPlanId).toBe(draft.id);
    expect(decisions(ctx)).toEqual(["handoff"]);
    expect(decisions(ctx)).not.toContain("refused");
    expect(activePlanIds(ctx)).toEqual([draft.id]);
  });

  test("two ticks produce one handoff, no refusal and one active plan", async () => {
    const ctx = advanceCtx();
    const draft = createPlan(ctx, "draft");

    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);
    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(0);

    expect(decisions(ctx).filter((action) => action === "handoff")).toHaveLength(1);
    expect(decisions(ctx)).not.toContain("refused");
    expect(activePlanIds(ctx)).toEqual([draft.id]);
    expect(decisionCount(ctx)).toBe(1);
  });

  test("a replay after activation is already done, not a refusal", async () => {
    const ctx = advanceCtx();
    const draft = createPlan(ctx, "draft");
    expect(await advanceStewardState(ctx.conductor, fakePorts())).toBe(1);
    const state = readStewardState(ctx.db, ctx.workspaceId);
    if (!state) throw new Error("the Steward has no state after a handoff");

    const replay = preflightHandoff(
      ctx.db,
      ctx.workspaceId,
      state.fencingToken,
      handoffDecisionInput(draft.id),
      ctx.clock.now() + 60_000,
    );

    expect(replay.kind).toBe("already_done");
    expect(decisions(ctx)).not.toContain("refused");
    expect(decisions(ctx).filter((action) => action === "handoff")).toHaveLength(1);
  });
});
