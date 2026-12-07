import type { Database } from "bun:sqlite";
import type { PlanRow, PlanStatus, StepRow } from "#src/capabilities/plans/domain/plan.ts";

export function getPlan(db: Database, id: string): PlanRow | null {
  return (db.query("SELECT * FROM plans WHERE id = ?").get(id) as PlanRow | null) ?? null;
}

export function listPlans(db: Database, status?: PlanStatus): PlanRow[] {
  if (status) return db.query("SELECT * FROM plans WHERE status = ? ORDER BY created_at").all(status) as PlanRow[];
  return db.query("SELECT * FROM plans ORDER BY created_at").all() as PlanRow[];
}

export function getPlanSteps(db: Database, planId: string, version?: number): StepRow[] {
  const plan = getPlan(db, planId);
  if (!plan) return [];
  return db
    .query("SELECT * FROM steps WHERE plan_id = ? AND plan_version = ? ORDER BY priority DESC, created_at")
    .all(planId, version ?? plan.version) as StepRow[];
}

export function getStep(db: Database, id: string): StepRow | null {
  return (db.query("SELECT * FROM steps WHERE id = ?").get(id) as StepRow | null) ?? null;
}

export function getStepByKey(db: Database, planId: string, key: string): StepRow | null {
  const plan = getPlan(db, planId);
  if (!plan) return null;
  return (
    (db
      .query("SELECT * FROM steps WHERE plan_id = ? AND plan_version = ? AND key = ?")
      .get(planId, plan.version, key) as StepRow | null) ?? null
  );
}

export function countStepsByStatus(db: Database, planId: string): Record<string, number> {
  const rows = db
    .query(
      "SELECT status, COUNT(*) AS n FROM steps WHERE plan_id = ? AND plan_version = (SELECT version FROM plans WHERE id = ?) GROUP BY status",
    )
    .all(planId, planId) as { status: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}
