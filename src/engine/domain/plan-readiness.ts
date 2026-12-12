import type { Database } from "bun:sqlite";
import { z } from "zod";
import { getPlanSteps } from "#src/capabilities/plans/adapters/plan-repository.ts";
import type { StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { audit, transition } from "#src/engine/domain/audit.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const refreshReadyStepsRowSchema = z.object({ key: z.string() });

export function refreshReadySteps(db: Database, planId: string, now: number): string[] {
  return tx(db, () => {
    const steps = getPlanSteps(db, planId);
    const byKey = new Map(steps.map((s) => [s.key, s]));
    // A revised version keeps its done work in an earlier version. A new step
    // may depend on that key, so readiness resolves it across versions.
    const carriedDone = new Set(
      checkedRows(
        refreshReadyStepsRowSchema,
        db
          .query(
            `SELECT key FROM steps WHERE plan_id = ? AND plan_version < (SELECT version FROM plans WHERE id = ?) AND status = 'done'`,
          )
          .all(planId, planId),
      ).map((entry) => entry.key),
    );
    const readySteps: string[] = [];
    for (const step of steps) {
      if (step.status !== "pending") continue;
      const deps = parseJson<string[]>(step.depends_on_json, []);
      const hasDependenciesDone = deps.every((dep) => {
        const dependency = byKey.get(dep);
        return dependency ? dependency.status === "done" : carriedDone.has(dep);
      });
      if (hasDependenciesDone && transition(db, "steps", step.id, ["pending"], "ready", {}, now))
        readySteps.push(step.id);
    }
    return readySteps;
  });
}

/** Keys that are stale, or depend through the chain on something stale. */
function collectTaintedKeys(steps: readonly StepRow[]): Set<string> {
  const dependentsByKey = new Map<string, string[]>();
  for (const step of steps) {
    for (const dep of parseJson<string[]>(step.depends_on_json, [])) {
      const list = dependentsByKey.get(dep) ?? [];
      list.push(step.key);
      dependentsByKey.set(dep, list);
    }
  }
  const taintedKeys = new Set(steps.filter((s) => s.status === "stale" || s.status === "unverified").map((s) => s.key));
  const queue = [...taintedKeys];
  while (queue.length > 0) {
    const key = queue.shift();
    if (key === undefined) continue;
    for (const child of dependentsByKey.get(key) ?? []) {
      if (taintedKeys.has(child)) continue;
      taintedKeys.add(child);
      queue.push(child);
    }
  }
  return taintedKeys;
}

/**
 * Releases steps blocked only because a dependency was stale. A dependent runs
 * once every dependency is done or cancelled and nothing upstream of it is
 * stale; drift in an unrelated branch does not hold a healthy chain.
 */
export function releaseDependentSteps(db: Database, planId: string, now: number): number {
  const steps = getPlanSteps(db, planId);
  const blocked = steps.filter((step) => step.status === "blocked" && step.stale_reason === "dependency_stale");
  if (blocked.length === 0) return 0;
  const doneKeys = new Set(
    steps.filter((step) => step.status === "done" || step.status === "cancelled").map((step) => step.key),
  );
  for (const key of checkedRows(
    refreshReadyStepsRowSchema,
    db
      .query(`SELECT key FROM steps WHERE plan_id = ? AND plan_version < ? AND status = 'done'`)
      .all(planId, steps[0]?.plan_version ?? 0),
  )) {
    doneKeys.add(key.key);
  }
  const taintedKeys = collectTaintedKeys(steps);
  let released = 0;
  for (const step of blocked) {
    const deps = parseJson<string[]>(step.depends_on_json, []);
    if (deps.length === 0) continue;
    if (taintedKeys.has(step.key)) continue;
    if (!deps.every((dep) => doneKeys.has(dep))) continue;
    const changed = db
      .query(
        "UPDATE steps SET status = 'ready', stale_reason = NULL, updated_at = ? WHERE id = ? AND status = 'blocked'",
      )
      .run(now, step.id).changes;
    if (changed !== 1) continue;
    released += 1;
    audit(db, now, "system", "step.dependent_released", "step", step.id, undefined, { dependencies: deps });
  }
  return released;
}

/**
 * The single readiness step: release dependents that were only waiting on a
 * stale dependency, then promote pending steps whose dependencies are done.
 * Completion and dispatch both call this, so readiness never depends on which
 * code path finished the step.
 */
export function advancePlanReadiness(
  db: Database,
  planId: string,
  now: number,
): { released: number; readySteps: readonly string[] } {
  const released = releaseDependentSteps(db, planId, now);
  const readySteps = refreshReadySteps(db, planId, now);
  return { released, readySteps };
}
