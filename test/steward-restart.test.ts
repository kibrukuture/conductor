import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { StewardDecisionInput } from "#src/capabilities/steward/application/state.ts";
import { acquireStewardLease, readStewardState, recordDecision } from "#src/capabilities/steward/application/state.ts";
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
    observedPlanId: "pl",
    observedStatus: "active",
    observedFinish: "none",
    chosenPlanId: "pl",
    action: "handoff",
    reason: "landed",
    mergeCommit: "merge-sha",
  };
}

function decisionCount(db: Database): number {
  return rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM steward_decisions").get())?.n ?? 0;
}

describe("a Steward restart", () => {
  test("a crash after activation reconstructs one handoff and does not duplicate it", () => {
    const db = openDatabase(":memory:");
    seed(db);
    const firstLease = acquireStewardLease(db, "ws", "process-a", NOW, 1_000);
    expect(firstLease?.fencingToken).toBe(1);
    // Activation happened before the decision insert. The process dies here.
    expect(readStewardState(db, "ws")?.lastPlanId).toBeNull();
    expect(decisionCount(db)).toBe(0);

    const secondLease = acquireStewardLease(db, "ws", "process-b", NOW + 1_001, 1_000);
    expect(secondLease?.fencingToken).toBe(2);
    expect(readStewardState(db, "ws")?.lastPlanId).toBeNull();

    const recovery = recordDecision(db, "ws", 2, handoffInput(), NOW + 1_001);
    expect(recovery.isInserted).toBe(true);
    expect(recovery.decision.action).toBe("handoff");
    expect(readStewardState(db, "ws")?.lastPlanId).toBe("pl");
    expect(decisionCount(db)).toBe(1);

    const replay = recordDecision(db, "ws", 2, handoffInput(), NOW + 1_002);
    expect(replay.isInserted).toBe(false);
    expect(replay.decision.id).toBe(recovery.decision.id);
    expect(decisionCount(db)).toBe(1);
    expect(readStewardState(db, "ws")?.lastPlanId).toBe("pl");
  });

  test("a restarted owner replays a decision written before the crash", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "process-a", NOW, 1_000);
    const firstHandoff = recordDecision(db, "ws", 1, handoffInput(), NOW + 1);
    expect(firstHandoff.isInserted).toBe(true);

    const secondLease = acquireStewardLease(db, "ws", "process-b", NOW + 1_001, 1_000);
    expect(secondLease?.fencingToken).toBe(2);
    const replay = recordDecision(db, "ws", 2, handoffInput(), NOW + 1_002);
    expect(replay.isInserted).toBe(false);
    expect(replay.decision.id).toBe(firstHandoff.decision.id);
    expect(decisionCount(db)).toBe(1);
    expect(readStewardState(db, "ws")?.lastPlanId).toBe("pl");
  });
});
