import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { PlanRow, PlanStatus, StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { decodePlanRow, decodePlanRows, decodeStepRow, decodeStepRows } from "#src/engine/row-decoders.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import { checkedRows } from "#src/shared/schema.ts";

const countStepsByStatusRowSchema = z.object({ status: z.string(), n: z.number() });

export function getPlan(db: Database, id: string): PlanRow | null {
  const raw = db.query("SELECT * FROM plans WHERE id = ?").get(id);
  return raw === null ? null : decodePlanRow(raw);
}

export function listPlans(db: Database, status?: PlanStatus): PlanRow[] {
  if (status) return decodePlanRows(db.query("SELECT * FROM plans WHERE status = ? ORDER BY created_at").all(status));
  return decodePlanRows(db.query("SELECT * FROM plans ORDER BY created_at").all());
}

export function getPlanSteps(db: Database, planId: string, version?: number): StepRow[] {
  const plan = getPlan(db, planId);
  if (!plan) return [];
  return decodeStepRows(
    db
      .query("SELECT * FROM steps WHERE plan_id = ? AND plan_version = ? ORDER BY priority DESC, created_at")
      .all(planId, version ?? plan.version),
  );
}

export function getStep(db: Database, id: string): StepRow | null {
  const raw = db.query("SELECT * FROM steps WHERE id = ?").get(id);
  return raw === null ? null : decodeStepRow(raw);
}

export function getStepByKey(db: Database, planId: string, key: string): StepRow | null {
  const plan = getPlan(db, planId);
  if (!plan) return null;
  const raw = db
    .query("SELECT * FROM steps WHERE plan_id = ? AND plan_version = ? AND key = ?")
    .get(planId, plan.version, key);
  return raw === null ? null : decodeStepRow(raw);
}

export function countStepsByStatus(db: Database, planId: string): Record<string, number> {
  const rows = checkedRows(
    countStepsByStatusRowSchema,
    db
      .query(
        "SELECT status, COUNT(*) AS n FROM steps WHERE plan_id = ? AND plan_version = (SELECT version FROM plans WHERE id = ?) GROUP BY status",
      )
      .all(planId, planId),
  );
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}
