import { describe, expect, test } from "bun:test";
import { type TickHost, TickLoop } from "#src/capabilities/runs/index.ts";
import { ConductorError } from "#src/shared/core.ts";
import { makeCtx, type TestCtx } from "#test/helpers.ts";

interface TickHarness {
  readonly host: TickHost;
  readonly calls: string[];
  readonly logs: { message: string; fields: Record<string, unknown> | undefined }[];
}

function tickHarness(ctx: TestCtx, overrides: Partial<TickHost> = {}): TickHarness {
  const calls: string[] = [];
  const logs: { message: string; fields: Record<string, unknown> | undefined }[] = [];
  const host: TickHost = {
    db: ctx.db,
    config: ctx.conductor.config,
    now: ctx.conductor.now,
    sound: ctx.conductor.sound,
    logger: {
      info: () => undefined,
      warn: () => undefined,
      error: (message, fields) => {
        logs.push({ message, fields });
      },
    },
    maintenance: ctx.conductor.maintenance,
    pruneHistory: () => undefined,
    recordPlanOutcomes: () => undefined,
    heartbeatOwnedLeases: () => 0,
    reapStaleThreads: () => 0,
    checkContextPressure: () => Promise.resolve(0),
    pollRuntime: () => Promise.resolve([]),
    ingestRuntimeEvent: () => false,
    probeRuntimeHealth: () => Promise.resolve(0),
    processOutbox: () => Promise.resolve(0),
    planNewTasks: () => Promise.resolve(0),
    advanceCampaigns: () => Promise.resolve(0),
    advanceDelegations: () => 0,
    reconcileStaleRuns: () => Promise.resolve(0),
    reapStalledRuns: () => Promise.resolve(0),
    reapTimedOutRuns: () => Promise.resolve(0),
    reconcileUncertain: () => Promise.resolve(0),
    reconcileOrphanedSteps: () => 0,
    reconcileTruth: () => {
      calls.push("truth");
      return Promise.resolve(0);
    },
    advancePlanGraph: () => {
      calls.push("graph");
      return Promise.resolve(0);
    },
    rematerializeLostSessions: () => Promise.resolve({ replaced: 0, paused: 0 }),
    autoDecideApprovals: () => {
      calls.push("approvals");
      return Promise.resolve(0);
    },
    runFinalGates: () => {
      calls.push("final-gates");
      return Promise.resolve(0);
    },
    finishReadyPlans: () => {
      calls.push("finish");
      return Promise.resolve(0);
    },
    advanceStewardState: () => {
      calls.push("steward");
      return Promise.resolve(0);
    },
    escalateBlockedSteps: () => {
      calls.push("escalate");
      return Promise.resolve(0);
    },
    verifyPendingSteps: () => {
      calls.push("verify");
      return Promise.resolve(0);
    },
    dispatchReadySteps: () => {
      calls.push("dispatch");
      return Promise.resolve(0);
    },
    enqueueWriteBacks: () => 0,
    ...overrides,
  };
  return { host, calls, logs };
}

describe("the tick order", () => {
  test("finish runs before the Steward and the Steward before dispatch", async () => {
    const ctx = makeCtx({});
    const { host, calls } = tickHarness(ctx);

    await new TickLoop(host).tick();

    expect(calls).toEqual([
      "truth",
      "graph",
      "approvals",
      "final-gates",
      "finish",
      "steward",
      "escalate",
      "verify",
      "dispatch",
    ]);
    expect(calls.indexOf("truth")).toBeLessThan(calls.indexOf("graph"));
    expect(calls.indexOf("graph")).toBeLessThan(calls.indexOf("dispatch"));
    expect(calls.filter((call) => call === "steward")).toHaveLength(1);
    expect(calls.indexOf("finish")).toBeLessThan(calls.indexOf("steward"));
    expect(calls.indexOf("steward")).toBeLessThan(calls.indexOf("dispatch"));
  });

  test("a throwing Steward phase is one structured error and the tick still finishes", async () => {
    const ctx = makeCtx({});
    const { host, calls, logs } = tickHarness(ctx, {
      advanceStewardState: () => {
        calls.push("steward");
        return Promise.reject(new ConductorError("conflict", "stale Steward fencing token"));
      },
    });

    const result = await new TickLoop(host).tick();

    expect(calls).toEqual([
      "truth",
      "graph",
      "approvals",
      "final-gates",
      "finish",
      "steward",
      "escalate",
      "verify",
      "dispatch",
    ]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.message).toBe("steward phase failed");
    expect(logs[0]?.fields).toEqual({
      phase: "steward",
      error: "stale Steward fencing token",
      code: "conflict",
      retryable: false,
    });
    expect(result.dispatched).toBe(0);
  });
});
