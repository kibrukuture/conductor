import type { Database } from "bun:sqlite";
import { z } from "zod";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import type { TruthCandidate } from "#src/capabilities/truth/domain/reconcile.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const restoreMergedPlansRowSchema = z.object({
  id: z.string(),
  plan_id: z.string(),
  key: z.string(),
  stale_reason: z.string(),
});

const blockDependentStepsRowSchema = z.object({
  id: z.string(),
  key: z.string(),
  status: z.string(),
  depends_on_json: z.string(),
});

const requeueStaleStepsRowSchema = z.object({ plan_id: z.string() });

const staleStepRowSchema = z.object({
  id: z.string(),
  plan_id: z.string(),
  stale_reason: z.string().nullable(),
});

interface CommitCheck {
  readonly reason: string;
  readonly detail?: string;
}

const BLOCKABLE_STATES = new Set(["pending", "ready", "running", "verifying", "repairing"]);

const staleRowSchema = z.object({ id: z.string(), plan_id: z.string(), plan_version: z.number(), key: z.string() });

type StaleRow = z.infer<typeof staleRowSchema>;

/** Plans whose work is merged, as a subquery. */
export const MERGED_PLAN_IDS = "SELECT plan_id FROM plan_finish WHERE finish_status = 'merged'";

export function readStaleSteps(db: Database): StaleRow[] {
  return checkedRows(
    staleRowSchema,
    db.query("SELECT id, plan_id, plan_version, key FROM steps WHERE status = 'stale'").all(),
  );
}

/**
 * Puts back a merged plan that an older re-check reopened. It compared merged
 * work with whatever the project had become since, so a later change could send
 * finished steps back to an agent.
 */
export function restoreMergedPlans(db: Database, now: number): number {
  return tx(db, () => {
    const steps = checkedRows(
      restoreMergedPlansRowSchema,
      db
        .query(
          `SELECT id, plan_id, key, stale_reason FROM steps
           WHERE status IN ('stale', 'repairing', 'unverified') AND stale_reason IS NOT NULL
             AND plan_id IN (${MERGED_PLAN_IDS})`,
        )
        .all(),
    );
    for (const step of steps) {
      db.query("UPDATE steps SET status = 'done', stale_reason = NULL, updated_at = ? WHERE id = ?").run(now, step.id);
      appendTruthEvent(db, {
        stepId: step.id,
        runId: null,
        event: "step.reproven",
        payload: { key: step.key, previous: step.stale_reason, reason: "the plan is merged" },
        now,
      });
    }
    for (const planId of new Set(steps.map((step) => step.plan_id))) {
      db.query(
        `UPDATE plans SET status = 'done', updated_at = ?1 WHERE id = ?2 AND status IN ('active', 'blocked')
           AND NOT EXISTS (SELECT 1 FROM steps WHERE plan_id = ?2 AND plan_version = plans.version
                           AND status NOT IN ('done', 'cancelled'))`,
      ).run(now, planId);
    }
    return steps.length;
  });
}

export function staleStep(
  db: Database,
  candidate: TruthCandidate,
  commit: string,
  check: CommitCheck,
  now: number,
): boolean {
  return tx(db, () => {
    const changed = db
      .query("UPDATE steps SET status = 'stale', stale_reason = ?, updated_at = ? WHERE id = ? AND status = 'done'")
      .run(check.reason, now, candidate.step_id).changes;
    if (changed !== 1) return false;
    appendTruthEvent(db, {
      stepId: candidate.step_id,
      runId: candidate.run_id,
      event: "step.truth_drift_detected",
      commitSha: commit,
      treeSha: candidate.result_tree,
      evidenceHash: candidate.evidence_hash,
      payload: { key: candidate.key, reason: check.reason, detail: check.detail },
      now,
    });
    appendTruthEvent(db, {
      stepId: candidate.step_id,
      runId: candidate.run_id,
      event: "step.stale",
      commitSha: commit,
      treeSha: candidate.result_tree,
      evidenceHash: candidate.evidence_hash,
      payload: { key: candidate.key, reason: check.reason },
      now,
    });
    return true;
  });
}

export function blockDependentSteps(
  db: Database,
  planId: string,
  planVersion: number,
  staleKeys: ReadonlySet<string>,
  now: number,
): number {
  if (staleKeys.size === 0) return 0;
  const planSteps = checkedRows(
    blockDependentStepsRowSchema,
    db
      .query("SELECT id, key, status, depends_on_json FROM steps WHERE plan_id = ? AND plan_version = ?")
      .all(planId, planVersion),
  );
  const dependentSteps = new Map<string, typeof planSteps>();
  for (const step of planSteps) {
    for (const dependency of parseJson<string[]>(step.depends_on_json, [])) {
      const list = dependentSteps.get(dependency) ?? [];
      list.push(step);
      dependentSteps.set(dependency, list);
    }
  }

  let blocked = 0;
  const seen = new Set<string>();
  const queue = [...staleKeys];
  while (queue.length > 0) {
    const key = queue.shift();
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    for (const step of dependentSteps.get(key) ?? []) {
      if (seen.has(step.key)) continue;
      queue.push(step.key);
      if (!BLOCKABLE_STATES.has(step.status)) continue;
      const changed = db
        .query(
          "UPDATE steps SET status = 'blocked', stale_reason = 'dependency_stale', updated_at = ? WHERE id = ? AND status = ?",
        )
        .run(now, step.id, step.status).changes;
      if (changed !== 1) continue;
      blocked++;
      appendTruthEvent(db, {
        stepId: step.id,
        runId: null,
        event: "step.dependent_blocked",
        payload: { key: step.key, dependency: key, reason: "dependency_stale" },
        now,
      });
    }
  }
  return blocked;
}

/**
 * Re-proves done steps on tick: the recorded commit must still exist, belong
 * to the plan branch, carry the recorded tree and paths, and survive reverts
 * and protected-file changes. A broken claim becomes `stale`; every dependent
 * step that could still run is blocked and the plan is left for repair.
 */

/**
 * The defined exit for a stale verdict: requeue it for repair in the same
 * tick. Without this, stale is a dead end and every dependent stays blocked.
 * The row keeps stale_reason so the repair prompt names the cause.
 */
export function requeueStaleSteps(db: Database, now: number): number {
  restoreMergedPlans(db, now);
  return tx(db, () => {
    // A repair cannot dispatch while its plan is blocked, and blocking is only
    // allowed when no remedy exists. Reopen any plan that owns a repair.
    const repairPlans = checkedRows(
      requeueStaleStepsRowSchema,
      db
        .query(
          "SELECT DISTINCT s.plan_id AS plan_id FROM steps s JOIN plans p ON p.id = s.plan_id WHERE s.status IN ('repairing', 'stale') AND p.status = 'blocked'",
        )
        .all(),
    );
    for (const repairPlan of repairPlans) {
      db.query("UPDATE plans SET status = 'active', updated_at = ? WHERE id = ? AND status = 'blocked'").run(
        now,
        repairPlan.plan_id,
      );
    }
    const steps = checkedRows(
      staleStepRowSchema,
      db.query("SELECT id, plan_id, stale_reason FROM steps WHERE status = 'stale'").all(),
    );
    for (const step of steps) {
      const changed = db
        .query("UPDATE steps SET status = 'repairing', updated_at = ? WHERE id = ? AND status = 'stale'")
        .run(now, step.id).changes;
      if (changed !== 1) continue;
      appendTruthEvent(db, {
        stepId: step.id,
        runId: null,
        event: "step.repair_required",
        commitSha: null,
        treeSha: null,
        evidenceHash: null,
        payload: { planId: step.plan_id, reason: step.stale_reason ?? "stale" },
        now,
      });
    }
    return steps.length;
  });
}
