import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  ensurePlanFinish,
  getPlanFinish,
  recordFinishAttempt,
  recordFinishDetails,
  recordFinishMerge,
  requirePlanFinish,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { createPlan } from "#src/engine/domain/plans.ts";
import { setPlanFinishStatus } from "#src/engine/domain.ts";
import { mustExist, toJson } from "#src/shared/core.ts";
import { MIGRATIONS, type Migration, migrate, openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const BEFORE_RECORD: Migration[] = MIGRATIONS.filter((migration) => migration.version <= 27);

function seedSession(db: Database): void {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws','/tmp',?,?)").run(
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
}

function oldPlan(db: Database, id: string, status: string, error: string | null = null): void {
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, final_check_status, finish_status, finish_error_json, created_at, updated_at)
     VALUES (?, 'se', 1, ?, 'goal', 'active', 'none', ?, ?, ?, ?)`,
  ).run(id, id, status, error, NOW, NOW);
}

function planAt27(): Database {
  const db = openDatabase(":memory:", { migrations: BEFORE_RECORD });
  seedSession(db);
  oldPlan(db, "merged-plan", "failed", toJson({ check: "old", owner: "ops", at: NOW }));
  oldPlan(db, "waiting-plan", "waiting");
  oldPlan(db, "failed-plan", "failed", toJson({ check: "gate", owner: "ops", at: NOW }));
  oldPlan(db, "none-plan", "none");
  appendTruthEvent(db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: "head-1",
    payload: { planId: "merged-plan", mergeCommit: "merge-1", head: "head-1", pr: 9, url: "https://example/9" },
    now: NOW + 5,
  });
  return db;
}

function newPlan(db: Database, key = "one") {
  seedSession(db);
  return createPlan(db, {
    sessionId: "se",
    title: "finish record",
    goal: "prove the record",
    steps: [{ key, title: key, description: "do the work", acceptance: [{ kind: "command", command: "true" }] }],
    now: NOW,
  });
}

describe("the plan finish record", () => {
  test("the migration backfills every plan, including the merge facts", () => {
    const db = planAt27();
    migrate(db, MIGRATIONS);

    const merged = mustExist(getPlanFinish(db, "merged-plan"), "merged record");
    expect(merged.finish_status).toBe("merged");
    expect(merged.finish_merge_commit).toBe("merge-1");
    expect(merged.finish_merged_at).toBe(NOW + 5);
    expect(merged.finish_branch_deleted_at).toBe(NOW + 5);
    expect(merged.finish_error_json).toBeNull();
    expect(JSON.parse(merged.finish_pr_json ?? "{}")).toEqual({
      number: 9,
      url: "https://example/9",
      headSha: "head-1",
      state: "merged",
    });

    expect(mustExist(getPlanFinish(db, "waiting-plan"), "waiting record").finish_status).toBe("waiting");
    const failed = mustExist(getPlanFinish(db, "failed-plan"), "failed record");
    expect(failed.finish_status).toBe("failed");
    expect(JSON.parse(failed.finish_error_json ?? "{}")).toMatchObject({ check: "gate", owner: "ops" });
    const untouched = mustExist(getPlanFinish(db, "none-plan"), "none record");
    expect(untouched.finish_status).toBe("none");
    expect(untouched.finish_merged_at).toBeNull();
    expect(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM plan_finish").get())?.n).toBe(4);
  });

  test("a new plan owns a none record from the same transaction", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);
    const record = requirePlanFinish(db, plan.id);
    expect(record.finish_status).toBe("none");
    expect(record.finish_started_at).toBeNull();
  });

  test("a plan without a record is refused, not repaired silently", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);
    db.query("DELETE FROM plan_finish WHERE plan_id = ?").run(plan.id);
    expect(getPlanFinish(db, plan.id)).toBeNull();
    expect(() => requirePlanFinish(db, plan.id)).toThrow(/has no finish record/);
    expect(() => setPlanFinishStatus(db, plan.id, "pending", NOW)).toThrow(/has no finish record/);
  });

  test("status moves through the guard and writes both tables together", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);

    expect(setPlanFinishStatus(db, plan.id, "merged", NOW)).toBe(false);
    expect(requirePlanFinish(db, plan.id).finish_status).toBe("none");

    expect(setPlanFinishStatus(db, plan.id, "pending", NOW)).toBe(true);
    expect(setPlanFinishStatus(db, plan.id, "waiting", NOW)).toBe(true);
    expect(setPlanFinishStatus(db, plan.id, "merged", NOW)).toBe(true);
    const record = requirePlanFinish(db, plan.id);
    expect(record.finish_status).toBe("merged");
    const columns = mustExist(
      checkedRow(
        z.object({ finish_status: z.string() }),
        db.query("SELECT finish_status FROM plans WHERE id = ?").get(plan.id),
      ),
      "plan columns",
    );
    expect(columns.finish_status).toBe("merged");
  });

  test("a failed finish stores the check and owner in both places and blocks", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);
    db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    expect(setPlanFinishStatus(db, plan.id, "pending", NOW)).toBe(true);
    expect(setPlanFinishStatus(db, plan.id, "failed", NOW, { check: "gate: failure", owner: "ops" })).toBe(true);

    const record = requirePlanFinish(db, plan.id);
    const stored = mustExist(
      checkedRow(
        z.object({ finish_error_json: z.string(), status: z.string() }),
        db.query("SELECT finish_error_json, status FROM plans WHERE id = ?").get(plan.id),
      ),
      "plan columns",
    );
    const errorJson = mustExist(record.finish_error_json, "record error");
    expect(JSON.parse(errorJson)).toMatchObject({ check: "gate: failure", owner: "ops" });
    expect(stored.finish_error_json).toBe(errorJson);
    expect(stored.status).toBe("blocked");
  });

  test("a first start and a first merge are not overwritten by a retry", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);
    recordFinishAttempt(db, plan.id, NOW);
    recordFinishAttempt(db, plan.id, NOW + 1_000);
    expect(requirePlanFinish(db, plan.id).finish_started_at).toBe(NOW);

    recordFinishMerge(db, plan.id, { number: 4, url: "https://example/4", headSha: "head-4" }, "merge-4", NOW + 2_000);
    recordFinishMerge(db, plan.id, { number: 4, url: "https://example/4", headSha: "head-4" }, "merge-4", NOW + 9_000);
    const record = requirePlanFinish(db, plan.id);
    expect(record.finish_merged_at).toBe(NOW + 2_000);
    expect(record.finish_branch_deleted_at).toBe(NOW + 2_000);
  });

  test("an equal status heals a drifted compatibility column", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);
    db.query("UPDATE plans SET finish_status = 'waiting' WHERE id = ?").run(plan.id);
    expect(setPlanFinishStatus(db, plan.id, "none", NOW)).toBe(true);
    expect(requirePlanFinish(db, plan.id).finish_status).toBe("none");
    expect(
      checkedRow(
        z.object({ finish_status: z.string() }),
        db.query("SELECT finish_status FROM plans WHERE id = ?").get(plan.id),
      )?.finish_status,
    ).toBe("none");
  });

  test("the record keeps the pull request, gate, retry and merge facts", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);
    recordFinishDetails(
      db,
      plan.id,
      {
        startedAt: NOW,
        waitingReason: "pull request 4 gate is pending",
        nextRetryAt: NOW + 30_000,
        prJson: toJson({ number: 4, url: "https://example/4", headSha: "head-4", state: "open" }),
        gateJson: toJson({ status: "pending", runUrl: "https://ci/4", startedAt: NOW }),
      },
      NOW,
    );
    const waiting = requirePlanFinish(db, plan.id);
    expect(waiting.finish_started_at).toBe(NOW);
    expect(waiting.finish_next_retry_at).toBe(NOW + 30_000);
    expect(JSON.parse(waiting.finish_pr_json ?? "{}")).toMatchObject({ number: 4, state: "open" });

    recordFinishDetails(
      db,
      plan.id,
      { mergeCommit: "merge-4", mergedAt: NOW + 60_000, branchDeletedAt: NOW + 61_000 },
      NOW,
    );
    const merged = requirePlanFinish(db, plan.id);
    expect(merged.finish_merge_commit).toBe("merge-4");
    expect(merged.finish_merged_at).toBe(NOW + 60_000);
    expect(merged.finish_branch_deleted_at).toBe(NOW + 61_000);
  });

  test("the schema rejects an unknown status and invalid JSON", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);
    expect(() => ensurePlanFinish(db, plan.id, NOW)).not.toThrow();
    expect(() =>
      db
        .query(
          "INSERT INTO plan_finish (plan_id, finish_status, created_at, updated_at) VALUES ('other', 'bogus', ?, ?)",
        )
        .run(NOW, NOW),
    ).toThrow();
    expect(() =>
      db.query("UPDATE plan_finish SET finish_pr_json = 'not json' WHERE plan_id = ?").run(plan.id),
    ).toThrow();
  });

  test("deleting the plan deletes its record", () => {
    const db = openDatabase(":memory:");
    const plan = newPlan(db);
    db.query("DELETE FROM plans WHERE id = ?").run(plan.id);
    expect(getPlanFinish(db, plan.id)).toBeNull();
  });
});
