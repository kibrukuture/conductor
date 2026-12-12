import type { Database } from "bun:sqlite";
import type { PlanningRequestRow, PlanningStatus } from "#src/engine/domain/types.ts";
import { planningRequestRowSchema } from "#src/engine/domain/types.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

export function createPlanningRequest(
  db: Database,
  input: {
    id: string;
    sessionId: string;
    taskId?: string | null | undefined;
    stepId?: string | undefined;
    goal: string;
    now: number;
  },
): PlanningRequestRow {
  db.query(
    `INSERT INTO planning_requests (id, session_id, task_id, step_id, goal, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(input.id, input.sessionId, input.taskId ?? null, input.stepId ?? null, input.goal, input.now, input.now);
  return mustExist(getPlanningRequest(db, input.id), "row");
}

export function getPlanningRequest(db: Database, id: string): PlanningRequestRow | null {
  return checkedRow(planningRequestRowSchema, db.query("SELECT * FROM planning_requests WHERE id = ?").get(id)) ?? null;
}

export function listPlanningRequests(db: Database, status?: PlanningStatus): PlanningRequestRow[] {
  if (status) {
    return checkedRows(
      planningRequestRowSchema,
      db.query("SELECT * FROM planning_requests WHERE status = ? ORDER BY created_at").all(status),
    );
  }
  return checkedRows(planningRequestRowSchema, db.query("SELECT * FROM planning_requests ORDER BY created_at").all());
}

export function updatePlanningRequest(
  db: Database,
  id: string,
  fields: { status?: PlanningStatus; planId?: string | null; runId?: string | null; error?: string | null },
  now: number,
): PlanningRequestRow {
  const sets: string[] = ["updated_at = ?"];
  const bindings: (string | number | null)[] = [now];
  if (fields.status !== undefined) {
    sets.push("status = ?");
    bindings.push(fields.status);
  }
  if (fields.planId !== undefined) {
    sets.push("plan_id = ?");
    bindings.push(fields.planId);
  }
  if (fields.runId !== undefined) {
    sets.push("run_id = ?");
    bindings.push(fields.runId);
  }
  if (fields.error !== undefined) {
    sets.push("error = ?");
    bindings.push(fields.error);
  }
  db.query(`UPDATE planning_requests SET ${sets.join(", ")} WHERE id = ?`).run(...bindings, id);
  return mustExist(getPlanningRequest(db, id), "row");
}

// ------------------------------------------------------------------- search

/** Upserts one searchable entity. The FTS table follows through triggers. */
