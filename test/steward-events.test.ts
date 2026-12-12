import { describe, expect, test } from "bun:test";
import { z } from "zod";
import type { StewardAction, StewardDecisionInput } from "#src/capabilities/steward/application/state.ts";
import { acquireStewardLease, recordDecision } from "#src/capabilities/steward/application/state.ts";
import { parseRecord } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const ACTIONS: StewardAction[] = [
  "handoff",
  "landed",
  "finish_gap",
  "waiting",
  "pool_empty",
  "multiple_active",
  "waiting_for_capacity",
  "awaiting_approval",
  "refused",
  "circuit_open",
  "paused",
  "stalled",
  "abandoned",
];

function input(action: StewardAction, planId: string): StewardDecisionInput {
  return {
    observedPlanId: planId,
    observedStatus: "active",
    observedFinish: "none",
    chosenPlanId: planId,
    action,
    reason: action === "finish_gap" ? "missing: finish_merge_commit" : action,
    mergeCommit: action === "landed" ? "merge-sha" : null,
  };
}

describe("the Steward truth events", () => {
  test("each action emits one named event with the decision facts", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "plan",
      goal: "goal",
      steps: [{ key: "s1", title: "one", description: "one", acceptance: [] }],
    });
    const now = ctx.clock.now();
    const lease = acquireStewardLease(ctx.db, ctx.workspaceId, "tester", now, 60_000);
    expect(lease?.fencingToken).toBe(1);

    for (const action of ACTIONS) {
      const result = recordDecision(ctx.db, ctx.workspaceId, 1, input(action, plan.id), now);
      expect(result.isInserted).toBe(true);
      const event = checkedRow(
        z.object({ commit_sha: z.string().nullable(), payload_json: z.string() }),
        ctx.db
          .query("SELECT commit_sha, payload_json FROM truth_events WHERE event = ? LIMIT 1")
          .get(`steward.${action}`),
      );
      expect(event).not.toBeNull();
      const payload = parseRecord(event?.payload_json ?? "{}");
      expect(payload["workspaceId"]).toBe(ctx.workspaceId);
      expect(payload["planId"]).toBe(plan.id);
      expect(payload["chosenPlanId"]).toBe(plan.id);
      expect(payload["token"]).toBe(1);
      expect(payload["key"]).toBe(result.decision.idempotencyKey);
      expect(payload["reason"]).toBe(action === "finish_gap" ? "missing: finish_merge_commit" : action);
      if (action === "landed") {
        expect(event?.commit_sha).toBe("merge-sha");
        expect(payload["mergeCommit"]).toBe("merge-sha");
      } else {
        expect(event?.commit_sha).toBeNull();
      }
      if (action === "finish_gap") expect(payload["missing"]).toBe("missing: finish_merge_commit");
    }

    expect(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM truth_events WHERE event LIKE 'steward.%'").get(),
      )?.n,
    ).toBe(ACTIONS.length);
  });

  test("a duplicate idempotency key emits nothing", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "plan",
      goal: "goal",
      steps: [{ key: "s1", title: "one", description: "one", acceptance: [] }],
    });
    const now = ctx.clock.now();
    acquireStewardLease(ctx.db, ctx.workspaceId, "tester", now, 60_000);
    const decision = input("waiting", plan.id);

    expect(recordDecision(ctx.db, ctx.workspaceId, 1, decision, now).isInserted).toBe(true);
    expect(recordDecision(ctx.db, ctx.workspaceId, 1, decision, now).isInserted).toBe(false);
    expect(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM truth_events WHERE event = 'steward.waiting'").get(),
      )?.n,
    ).toBe(1);
    expect(
      checkedRow(
        countRowSchema,
        ctx.db.query("SELECT COUNT(*) AS n FROM steward_decisions WHERE action = 'waiting'").get(),
      )?.n,
    ).toBe(1);
  });
});
