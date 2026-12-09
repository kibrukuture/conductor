import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { StewardDecisionInput } from "#src/capabilities/steward/application/state.ts";
import {
  acquireStewardLease,
  assertFenceToken,
  readStewardState,
  recordDecision,
  releaseStewardLease,
} from "#src/capabilities/steward/application/state.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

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

function decisionCount(db: Database): number {
  return rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM steward_decisions").get())?.n ?? 0;
}

describe("the Steward fence", () => {
  test("a stale token cannot write a decision or a decision timestamp", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 1_000);
    const firstState = readStewardState(db, "ws");
    expect(firstState?.fencingToken).toBe(1);

    releaseStewardLease(db, "ws", "first-owner", NOW + 1);
    acquireStewardLease(db, "ws", "second-owner", NOW + 2, 1_000);
    const secondState = readStewardState(db, "ws");
    expect(secondState?.fencingToken).toBe(2);
    expect(secondState?.lastDecisionAt).toBeNull();

    expect(assertFenceToken(db, "ws", 1, NOW + 3)).toBe(false);
    expect(readStewardState(db, "ws")?.lastDecisionAt).toBeNull();
    expect(() => recordDecision(db, "ws", 1, handoffInput(), NOW + 3)).toThrow();
    expect(decisionCount(db)).toBe(0);
  });

  test("the current token writes a decision and records the handed-off plan", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 1_000);
    const currentState = readStewardState(db, "ws");
    expect(currentState?.fencingToken).toBe(1);

    expect(assertFenceToken(db, "ws", 1, NOW + 1)).toBe(true);
    expect(readStewardState(db, "ws")?.lastDecisionAt).toBe(NOW + 1);

    const result = recordDecision(db, "ws", 1, handoffInput(), NOW + 2);
    expect(result.isInserted).toBe(true);
    expect(result.decision.fencingToken).toBe(1);
    expect(result.decision.action).toBe("handoff");
    expect(decisionCount(db)).toBe(1);
    expect(readStewardState(db, "ws")?.lastPlanId).toBe("pl");
  });

  test("a new token writes under its own fence", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 1_000);
    releaseStewardLease(db, "ws", "first-owner", NOW + 1);
    const secondState = acquireStewardLease(db, "ws", "second-owner", NOW + 2, 1_000);
    expect(secondState?.fencingToken).toBe(2);

    const result = recordDecision(db, "ws", 2, handoffInput(), NOW + 3);
    expect(result.isInserted).toBe(true);
    expect(result.decision.fencingToken).toBe(2);
    expect(decisionCount(db)).toBe(1);
  });
});
