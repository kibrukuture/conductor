import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { StewardDecisionInput } from "#src/capabilities/steward/application/state.ts";
import {
  acquireStewardLease,
  readStewardState,
  recordDecision,
  stewardIdempotencyKey,
} from "#src/capabilities/steward/application/state.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_040_000;

function seed(db: Database): void {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws','/tmp',?,?)").run(
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES ('pl','se',1,'plan','goal','active',?,?)",
  ).run(NOW, NOW);
}

function decisionCount(db: Database): number {
  return rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM steward_decisions").get())?.n ?? 0;
}

function waitingInput(): StewardDecisionInput {
  return {
    campaignId: null,
    observedPlanId: "pl",
    observedStatus: "active",
    observedFinish: "none",
    chosenPlanId: null,
    action: "waiting",
    reason: "nothing to do",
    mergeCommit: null,
  };
}

function poolInput(): StewardDecisionInput {
  return {
    campaignId: null,
    observedPlanId: null,
    observedStatus: null,
    observedFinish: null,
    chosenPlanId: null,
    action: "pool_empty",
    reason: "no drafts",
    mergeCommit: null,
  };
}

function handoffInput(): StewardDecisionInput {
  return {
    campaignId: null,
    observedPlanId: null,
    observedStatus: null,
    observedFinish: null,
    chosenPlanId: "pl",
    action: "handoff",
    reason: "landed",
    mergeCommit: "merge-sha",
  };
}

function approvalInput(): StewardDecisionInput {
  return {
    campaignId: null,
    observedPlanId: null,
    observedStatus: null,
    observedFinish: null,
    chosenPlanId: "pl",
    action: "awaiting_approval",
    reason: "needs a human",
    mergeCommit: null,
  };
}

describe("the Steward decision ledger", () => {
  test("the same snapshot inserts one decision", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 60_000);

    const firstWaiting = recordDecision(db, "ws", 1, waitingInput(), NOW);
    expect(firstWaiting.isInserted).toBe(true);
    const sameMinuteWaiting = recordDecision(db, "ws", 1, waitingInput(), NOW + 10);
    expect(sameMinuteWaiting.isInserted).toBe(false);
    expect(sameMinuteWaiting.decision.id).toBe(firstWaiting.decision.id);
    expect(decisionCount(db)).toBe(1);
  });

  test("a waiting observation is bucketed by the minute", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 60_000);

    expect(recordDecision(db, "ws", 1, waitingInput(), NOW).isInserted).toBe(true);
    expect(recordDecision(db, "ws", 1, waitingInput(), NOW + 59_999).isInserted).toBe(false);
    expect(recordDecision(db, "ws", 1, waitingInput(), NOW + 60_000).isInserted).toBe(true);
    expect(decisionCount(db)).toBe(2);

    const firstKey = stewardIdempotencyKey("ws", waitingInput(), NOW);
    expect(stewardIdempotencyKey("ws", waitingInput(), NOW + 10)).toBe(firstKey);
    expect(stewardIdempotencyKey("ws", waitingInput(), NOW + 60_000)).not.toBe(firstKey);
  });

  test("a non-waiting observation has one stable key", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 60_000);

    expect(recordDecision(db, "ws", 1, poolInput(), NOW).isInserted).toBe(true);
    expect(recordDecision(db, "ws", 1, poolInput(), NOW + 60_000).isInserted).toBe(false);
    expect(decisionCount(db)).toBe(1);
    expect(stewardIdempotencyKey("ws", poolInput(), NOW)).toBe(stewardIdempotencyKey("ws", poolInput(), NOW + 60_000));
  });

  test("a handoff and an approval both record the chosen plan once", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 60_000);

    const handoff = recordDecision(db, "ws", 1, handoffInput(), NOW);
    expect(handoff.isInserted).toBe(true);
    expect(readStewardState(db, "ws")?.lastPlanId).toBe("pl");
    expect(recordDecision(db, "ws", 1, handoffInput(), NOW + 1).isInserted).toBe(false);

    const approval = recordDecision(db, "ws", 1, approvalInput(), NOW + 2);
    expect(approval.isInserted).toBe(true);
    expect(readStewardState(db, "ws")?.lastPlanId).toBe("pl");
    expect(recordDecision(db, "ws", 1, approvalInput(), NOW + 3).isInserted).toBe(false);
    expect(decisionCount(db)).toBe(2);
  });
});
