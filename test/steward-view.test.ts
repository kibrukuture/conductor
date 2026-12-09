import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { stewardView } from "#src/capabilities/steward/application/view.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;
const WORKSPACE_ONE = "ws-one";
const WORKSPACE_TWO = "ws-two";
const SESSION_ONE = "se-one";
const SESSION_TWO = "se-two";
const FIRST_PLAN = "pl-one";
const SECOND_PLAN = "pl-two";
const THIRD_PLAN = "pl-three";

function ensureStateTables(db: Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS steward_state (
  workspace_id TEXT PRIMARY KEY,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  fencing_token INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_decision_at INTEGER,
  last_plan_id TEXT,
  last_progress_at INTEGER,
  last_progress_plan_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS steward_decisions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  campaign_id TEXT,
  observed_plan_id TEXT,
  observed_status TEXT,
  observed_finish TEXT,
  chosen_plan_id TEXT,
  action TEXT NOT NULL,
  reason TEXT,
  fencing_token INTEGER NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS steward_deferrals (
  plan_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  deferred_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  deferred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`);
}

function addWorkspace(db: Database, id: string, name: string, root: string): void {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    id,
    name,
    root,
    NOW,
    NOW,
  );
}

function addSession(db: Database, id: string, workspaceId: string): void {
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES (?, ?, 'opencode', ?, ?, ?)",
  ).run(id, workspaceId, id, NOW, NOW);
}

function addPlan(
  db: Database,
  input: {
    id: string;
    sessionId: string;
    version: number;
    status: string;
    campaignId?: string | null;
    createdAt: number;
    branch?: string | null;
    baseCommit?: string | null;
    finalCheck?: string;
  },
): void {
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, campaign_id, branch, base_commit,
       final_check_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'goal', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.sessionId,
    input.version,
    input.id,
    input.status,
    input.campaignId ?? null,
    input.branch ?? `conductor/${input.id}`,
    input.baseCommit ?? "base-sha",
    input.finalCheck ?? "passed",
    input.createdAt,
    input.createdAt,
  );
}

function addStep(
  db: Database,
  input: { id: string; planId: string; planVersion: number; key: string; status: string; updatedAt: number },
): void {
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json,
       depends_on_json, status, attempt_count, max_attempts, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'd', '[]', '[]', ?, 1, 3, ?, ?)`,
  ).run(
    input.id,
    input.planId,
    input.planVersion,
    input.key,
    input.key,
    input.status,
    input.updatedAt,
    input.updatedAt,
  );
}

function markMerged(db: Database, planId: string): void {
  ensurePlanFinish(db, planId, NOW);
  db.query(
    `UPDATE plan_finish
     SET finish_status = 'merged', finish_merge_commit = 'merge-sha',
         finish_merged_at = ?, finish_branch_deleted_at = ?,
         finish_pr_json = ?, finish_gate_json = ?
     WHERE plan_id = ?`,
  ).run(
    NOW,
    NOW,
    JSON.stringify({ number: 7, url: "https://example.test/pr/7", headSha: "head-sha", state: "merged" }),
    JSON.stringify({ status: "success", runUrl: null, startedAt: null }),
    planId,
  );
  db.query("UPDATE plans SET finish_status = 'merged' WHERE id = ?").run(planId);
}

function addMergeEvent(db: Database, planId: string): void {
  appendTruthEvent(db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: "head-sha",
    payload: {
      planId,
      branch: `conductor/${planId}`,
      head: "head-sha",
      mergeCommit: "merge-sha",
      base: "master",
      pr: 7,
      url: "https://example.test/pr/7",
    },
    now: NOW,
  });
}

function addLease(db: Database, id: string, sessionId: string, releasedAt: number | null): void {
  db.query(
    `INSERT INTO leases (id, session_id, owner_id, acquired_at, heartbeat_at, expires_at, released_at, created_at, updated_at)
     VALUES (?, ?, 'owner', ?, ?, ?, ?, ?, ?)`,
  ).run(id, sessionId, NOW, NOW, NOW + 60_000, releasedAt, NOW, NOW);
}

function addRun(db: Database, id: string, stepId: string, sessionId: string, status: string, attempt = 1): void {
  db.query(
    `INSERT INTO runs (id, step_id, session_id, attempt, status, started_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, stepId, sessionId, attempt, status, NOW, NOW, NOW);
}

function addState(db: Database, workspaceId: string, lastPlanId: string): void {
  db.query(
    `INSERT INTO steward_state (workspace_id, lease_owner, lease_expires_at, fencing_token, paused,
       consecutive_failures, last_decision_at, last_plan_id, last_progress_at, last_progress_plan_id, updated_at)
     VALUES (?, 'owner', ?, 3, 0, 1, ?, ?, ?, ?, ?)`,
  ).run(workspaceId, NOW + 60_000, NOW, lastPlanId, NOW, lastPlanId, NOW);
}

function addDecision(db: Database, id: string, workspaceId: string, chosenPlanId: string): void {
  db.query(
    `INSERT INTO steward_decisions (id, workspace_id, campaign_id, observed_plan_id, observed_status,
       observed_finish, chosen_plan_id, action, reason, fencing_token, idempotency_key, created_at)
     VALUES (?, ?, NULL, NULL, NULL, NULL, ?, 'waiting', 'because', 3, ?, ?)`,
  ).run(id, workspaceId, chosenPlanId, id, NOW);
}

function addDeferral(db: Database, planId: string, workspaceId: string): void {
  db.query(
    `INSERT INTO steward_deferrals (plan_id, workspace_id, deferred_by, reason, deferred_at, created_at, updated_at)
     VALUES (?, ?, 'owner', 'later', ?, ?, ?)`,
  ).run(planId, workspaceId, NOW, NOW, NOW);
}

function fixture(): Database {
  const db = openDatabase(":memory:");
  ensureStateTables(db);
  addWorkspace(db, WORKSPACE_ONE, "one", "/tmp/one");
  addWorkspace(db, WORKSPACE_TWO, "two", "/tmp/two");
  addSession(db, SESSION_ONE, WORKSPACE_ONE);
  addSession(db, SESSION_TWO, WORKSPACE_TWO);

  addPlan(db, {
    id: FIRST_PLAN,
    sessionId: SESSION_ONE,
    version: 2,
    status: "done",
    createdAt: NOW,
  });
  addStep(db, {
    id: "st-old",
    planId: FIRST_PLAN,
    planVersion: 1,
    key: "old",
    status: "done",
    updatedAt: NOW,
  });
  addStep(db, {
    id: "st-current",
    planId: FIRST_PLAN,
    planVersion: 2,
    key: "current",
    status: "ready",
    updatedAt: NOW,
  });
  markMerged(db, FIRST_PLAN);
  addMergeEvent(db, FIRST_PLAN);

  addPlan(db, {
    id: THIRD_PLAN,
    sessionId: SESSION_ONE,
    version: 1,
    status: "draft",
    createdAt: NOW + 1,
  });
  addStep(db, {
    id: "st-third",
    planId: THIRD_PLAN,
    planVersion: 1,
    key: "third",
    status: "pending",
    updatedAt: NOW,
  });

  addPlan(db, {
    id: SECOND_PLAN,
    sessionId: SESSION_TWO,
    version: 1,
    status: "active",
    createdAt: NOW,
  });
  addStep(db, {
    id: "st-second",
    planId: SECOND_PLAN,
    planVersion: 1,
    key: "second",
    status: "running",
    updatedAt: NOW,
  });
  addMergeEvent(db, SECOND_PLAN);

  addLease(db, "lease-one", SESSION_ONE, null);
  addLease(db, "lease-released", SESSION_ONE, NOW);
  addLease(db, "lease-two", SESSION_TWO, null);
  addRun(db, "run-one", "st-current", SESSION_ONE, "running");
  addRun(db, "run-done", "st-current", SESSION_ONE, "succeeded", 2);
  addRun(db, "run-two", "st-second", SESSION_TWO, "queued");

  addState(db, WORKSPACE_ONE, FIRST_PLAN);
  addState(db, WORKSPACE_TWO, SECOND_PLAN);
  addDecision(db, "decision-one", WORKSPACE_ONE, FIRST_PLAN);
  addDecision(db, "decision-two", WORKSPACE_TWO, SECOND_PLAN);
  addDeferral(db, THIRD_PLAN, WORKSPACE_ONE);
  addDeferral(db, SECOND_PLAN, WORKSPACE_TWO);

  return db;
}

describe("the Steward read model", () => {
  test("the snapshot carries every workspace fact and no other workspace", () => {
    const db = fixture();
    const view = mustExist(stewardView(db, WORKSPACE_ONE, NOW), "view");

    expect(view.workspace).toEqual({ id: WORKSPACE_ONE, name: "one", rootPath: "/tmp/one" });
    expect(view.plans.map((plan) => plan.id)).toEqual([FIRST_PLAN, THIRD_PLAN]);
    expect(view.leases.map((lease) => lease.id)).toEqual(["lease-one"]);
    expect(view.runs.map((run) => run.id)).toEqual(["run-one"]);
    expect(view.stewardState?.workspaceId).toBe(WORKSPACE_ONE);
    expect(view.lastDecision?.id).toBe("decision-one");
    expect(view.deferrals.map((deferral) => deferral.planId)).toEqual([THIRD_PLAN]);

    const firstPlan = mustExist(
      view.plans.find((plan) => plan.id === FIRST_PLAN),
      "first plan",
    );
    expect(firstPlan.steps.map((step) => step.key)).toEqual(["current"]);
    expect(firstPlan.hasMergeEvent).toBe(true);
    expect(firstPlan.finish?.finishStatus).toBe("merged");
    expect(firstPlan.finish?.mergeCommit).toBe("merge-sha");
    expect(firstPlan.finish?.mergedAt).toBe(NOW);
    expect(firstPlan.finish?.branchDeletedAt).toBe(NOW);

    const thirdPlan = mustExist(
      view.plans.find((plan) => plan.id === THIRD_PLAN),
      "third plan",
    );
    expect(thirdPlan.hasMergeEvent).toBe(false);
    expect(thirdPlan.finish).toBeNull();
  });

  test("only the current plan version's steps are included", () => {
    const db = fixture();
    const view = mustExist(stewardView(db, WORKSPACE_ONE, NOW), "view");
    const firstPlan = mustExist(
      view.plans.find((plan) => plan.id === FIRST_PLAN),
      "first plan",
    );
    expect(firstPlan.steps).toHaveLength(1);
    expect(firstPlan.steps[0]?.key).toBe("current");
    expect(firstPlan.steps.some((step) => step.key === "old")).toBe(false);
  });

  test("the merge-event flag is true only for a plan with the event", () => {
    const db = fixture();
    const view = mustExist(stewardView(db, WORKSPACE_ONE, NOW), "view");
    expect(view.plans.find((plan) => plan.id === FIRST_PLAN)?.hasMergeEvent).toBe(true);
    expect(view.plans.find((plan) => plan.id === THIRD_PLAN)?.hasMergeEvent).toBe(false);
  });

  test("the call adds and changes no rows", () => {
    const db = fixture();
    const before = mustExist(rowOf<{ n: number }>(db.query("SELECT total_changes() AS n").get()), "changes").n;
    stewardView(db, WORKSPACE_ONE, NOW);
    const after = mustExist(rowOf<{ n: number }>(db.query("SELECT total_changes() AS n").get()), "changes").n;
    expect(after).toBe(before);
  });

  test("the same workspace and now produce the same snapshot", () => {
    const db = fixture();
    expect(stewardView(db, WORKSPACE_ONE, NOW)).toEqual(stewardView(db, WORKSPACE_ONE, NOW));
  });

  test("an unknown workspace has no snapshot", () => {
    const db = fixture();
    expect(stewardView(db, "missing", NOW)).toBeNull();
  });

  test("a missing state table yields an empty Steward state instead of a failed read", () => {
    const db = openDatabase(":memory:");
    addWorkspace(db, WORKSPACE_ONE, "one", "/tmp/one");
    addSession(db, SESSION_ONE, WORKSPACE_ONE);
    addPlan(db, { id: FIRST_PLAN, sessionId: SESSION_ONE, version: 1, status: "draft", createdAt: NOW });
    db.exec(
      "DROP TABLE IF EXISTS steward_state; DROP TABLE IF EXISTS steward_decisions; DROP TABLE IF EXISTS steward_deferrals;",
    );

    const view = mustExist(stewardView(db, WORKSPACE_ONE, NOW), "view");
    expect(view.stewardState).toBeNull();
    expect(view.lastDecision).toBeNull();
    expect(view.deferrals).toEqual([]);
  });
});
