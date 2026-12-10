import type { Database } from "bun:sqlite";
import { getPlan, getStep } from "#src/capabilities/plans/adapters/plan-repository.ts";
import type { StepRow, StepStatus } from "#src/capabilities/plans/domain/plan.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { audit, transition } from "#src/engine/domain/audit.ts";
import { advancePlanReadiness } from "#src/engine/domain/plan-readiness.ts";
import { evaluatePlan } from "#src/engine/domain/plans.ts";
import type { AttemptRow } from "#src/engine/domain/types.ts";
import { ConductorError, mustExist, row as rowOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export function appendAttempt(
  db: Database,
  input: { runId: string; number: number; promptHash: string; now: number },
): AttemptRow {
  const id = ulid();
  db.query(
    `INSERT INTO attempts (id, run_id, number, prompt_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, input.runId, input.number, input.promptHash, input.now, input.now);
  return mustExist(rowOf<AttemptRow>(db.query("SELECT * FROM attempts WHERE id = ?").get(id)), "row");
}

export function completeVerification(
  db: Database,
  input: { stepId: string; hasPassed: boolean; isRetryable?: boolean; now: number; failure?: unknown },
): StepRow {
  return tx(db, () => {
    const step = getStep(db, input.stepId);
    if (!step) throw new ConductorError("not_found", `step ${input.stepId}`);
    if (step.status !== "verifying") throw new ConductorError("conflict", `step is ${step.status}`);
    let nextStatus: StepStatus;
    let unboundRunId: string | null = null;
    if (input.hasPassed) {
      const runRow = rowOf<{ id: string; result_commit: string | null; no_code_change: number }>(
        db
          .query(
            "SELECT id, result_commit, no_code_change FROM runs WHERE step_id = ? AND status = 'succeeded' ORDER BY attempt DESC, created_at DESC LIMIT 1",
          )
          .get(step.id),
      );
      const childPlan = step.child_plan_id ? getPlan(db, step.child_plan_id) : null;
      const hasChildProof = childPlan?.status === "done";
      const hasBinding =
        hasChildProof || (runRow !== null && (runRow.no_code_change === 1 || runRow.result_commit !== null));
      nextStatus = hasBinding ? "done" : "unverified";
      unboundRunId = hasBinding ? null : (runRow?.id ?? null);
    } else if ((input.isRetryable ?? true) && step.attempt_count < step.max_attempts) {
      nextStatus = "repairing";
    } else {
      nextStatus = "blocked";
    }
    transition(db, "steps", step.id, ["verifying"], nextStatus, {}, input.now);
    db.query("UPDATE steps SET verify_next_at = NULL, transient_started_at = NULL WHERE id = ?").run(step.id);
    if (nextStatus === "done" || nextStatus === "repairing") {
      db.query("UPDATE steps SET stale_reason = NULL WHERE id = ? AND status = ?").run(step.id, nextStatus);
    } else if (nextStatus === "unverified") {
      db.query("UPDATE steps SET stale_reason = 'unbound' WHERE id = ? AND status = 'unverified'").run(step.id);
      appendTruthEvent(db, {
        stepId: step.id,
        runId: unboundRunId,
        event: "step.unverified",
        commitSha: null,
        payload: { reason: "unbound", detail: "the succeeded run has no commit binding" },
        now: input.now,
      });
    }
    audit(db, input.now, "system", "step.verified", "step", step.id, undefined, {
      hasPassed: input.hasPassed,
      nextStatus,
      failure: input.failure,
    });
    if (nextStatus === "done") {
      advancePlanReadiness(db, step.plan_id, input.now);
      evaluatePlan(db, step.plan_id, input.now);
    } else if (nextStatus === "blocked" || nextStatus === "unverified") {
      evaluatePlan(db, step.plan_id, input.now);
    }
    return mustExist(getStep(db, step.id), "row");
  });
}

// --------------------------------------------------------------------- tasks
