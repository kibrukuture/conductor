import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { evaluatePlan, setPlanFinishStatus } from "#src/engine/domain.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const PLAN = "pl-finish-phase";

function fixture(): Database {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', '/tmp', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se', 'ws', 'opencode', 'rt', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit, final_check_status, created_at, updated_at)
     VALUES (?, 'se', 1, 'finish', 'goal', 'active', 'conductor/x', 'base-sha', 'passed', ?, ?)`,
  ).run(PLAN, NOW, NOW);
  ensurePlanFinish(db, PLAN, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-one', ?, 1, 'one', 'one', 'd', '[]', '[]', 'done', ?, ?)`,
  ).run(PLAN, NOW, NOW);
  return db;
}

function merge(db: Database): void {
  appendTruthEvent(db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: "head-sha",
    payload: { planId: PLAN, mergeCommit: "merge-sha" },
    now: NOW,
  });
}

describe("plan finish phase", () => {
  test("work enters pending and then waiting", () => {
    const db = fixture();
    expect(getPlan(db, PLAN)?.finish_status).toBe("none");
    expect(setPlanFinishStatus(db, PLAN, "pending", NOW)).toBe(true);
    expect(getPlan(db, PLAN)?.finish_status).toBe("pending");
    expect(setPlanFinishStatus(db, PLAN, "waiting", NOW)).toBe(true);
    expect(getPlan(db, PLAN)?.finish_status).toBe("waiting");
  });

  test("a merged finish is required before the plan is done", () => {
    const db = fixture();
    merge(db);
    expect(evaluatePlan(db, PLAN, NOW)).toBe("active");
    expect(getPlan(db, PLAN)?.status).toBe("active");

    expect(setPlanFinishStatus(db, PLAN, "pending", NOW)).toBe(true);
    expect(setPlanFinishStatus(db, PLAN, "waiting", NOW)).toBe(true);
    expect(setPlanFinishStatus(db, PLAN, "merged", NOW)).toBe(true);
    expect(evaluatePlan(db, PLAN, NOW)).toBe("done");
    expect(getPlan(db, PLAN)?.status).toBe("done");
  });

  test("a failed finish stores the check and owner and blocks the plan", () => {
    const db = fixture();
    expect(setPlanFinishStatus(db, PLAN, "pending", NOW)).toBe(true);
    expect(setPlanFinishStatus(db, PLAN, "failed", NOW, { check: "gate: failure", owner: "ops" })).toBe(true);

    const plan = mustExist(getPlan(db, PLAN), "plan");
    expect(plan.finish_status).toBe("failed");
    expect(plan.status).toBe("blocked");
    const stored = mustExist(
      checkedRow(
        z.object({ finish_error_json: z.string().nullable() }),
        db.query("SELECT finish_error_json FROM plans WHERE id = ?").get(PLAN),
      ),
      "error",
    );
    expect(JSON.parse(stored.finish_error_json ?? "{}")).toMatchObject({ check: "gate: failure", owner: "ops" });

    const audits = checkedRows(
      z.object({ after_json: z.string() }),
      db.query("SELECT after_json FROM audit_log WHERE action = 'plan.finish_failed'").all(),
    );
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]?.after_json ?? "{}")).toMatchObject({ check: "gate: failure", owner: "ops" });
  });

  test("the migration adds finish_status with a none default", () => {
    const db = openDatabase(":memory:");
    const columns = checkedRows(
      z.object({ name: z.string(), dflt_value: z.string().nullable() }),
      db.query("PRAGMA table_info(plans)").all(),
    );
    const finish = columns.find((column) => column.name === "finish_status");
    expect(finish?.dflt_value).toContain("none");
  });
});
