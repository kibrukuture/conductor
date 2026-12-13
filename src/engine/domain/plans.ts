import type { Database } from "bun:sqlite";
import { decodeAcceptance } from "#src/agent/acceptance.ts";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlan, getPlanSteps, getStep } from "#src/capabilities/plans/adapters/plan-repository.ts";
import { validatePlanSteps } from "#src/capabilities/plans/application/validate-plan.ts";
import type { PlanRow, StepInput, StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { audit, transition } from "#src/engine/domain/audit.ts";
import { refreshReadySteps } from "#src/engine/domain/plan-readiness.ts";
import { indexFor } from "#src/engine/domain/search.ts";
import { ConductorError, mustExist, toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";

export {
  recordFinishAttempt,
  recordFinishDetails,
  recordFinishGate,
  recordFinishMerge,
  recordFinishNoChange,
  recordFinishWaiting,
} from "#src/capabilities/plans/adapters/finish-record.ts";
export type { FinishCheck, MergeFacts } from "#src/engine/domain/plan-status.ts";
export {
  evaluatePlan,
  hasMergeEvent,
  readMergeEvent,
  setPlanFinishStatus,
} from "#src/engine/domain/plan-status.ts";

export function createPlan(
  db: Database,
  input: {
    sessionId: string;
    title: string;
    goal: string;
    steps: StepInput[];
    budgetId?: string | null | undefined;
    finalCheck?: unknown[] | null | undefined;
    outcome?: string | null | undefined;
    author?: string | undefined;
    reason?: string | undefined;
    now: number;
  },
): PlanRow {
  return tx(db, () => {
    validatePlanSteps(input.steps);
    if (input.finalCheck && decodeAcceptance(input.finalCheck) === null) {
      throw new ConductorError("invalid_input", "the final check has an acceptance criterion of an unknown shape");
    }
    const id = ulid();
    const finalCheck = input.finalCheck && input.finalCheck.length > 0 ? toJson(input.finalCheck) : null;
    db.query(
      `INSERT INTO plans (id, session_id, outcome_json, version, title, goal, status, budget_id, final_check_json, final_check_status, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.sessionId,
      input.outcome ? toJson({ text: input.outcome }) : null,
      input.title,
      input.goal,
      input.budgetId ?? null,
      finalCheck,
      // The Conductor check is owed by every plan, with or without extra criteria.
      "pending",
      input.now,
      input.now,
    );
    db.query(
      `INSERT INTO plan_versions (id, plan_id, version, diff_json, author, reason, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
    ).run(
      ulid(),
      id,
      toJson({ steps: input.steps }),
      input.author ?? "system",
      input.reason ?? "initial plan",
      input.now,
      input.now,
    );
    for (const step of input.steps) {
      const stepId = ulid();
      db.query(
        `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json,
           status, priority, max_attempts, attempt_count, model, runtime, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?, ?)`,
      ).run(
        stepId,
        id,
        step.key,
        step.title,
        step.description,
        toJson(step.acceptance ?? []),
        toJson(step.dependsOn ?? []),
        step.priority ?? 0,
        step.maxAttempts ?? 3,
        step.model ?? null,
        step.runtime ?? null,
        input.now,
        input.now,
      );
      indexFor(db, "step", stepId, `${step.title} ${step.description}`, input.now);
    }
    indexFor(db, "plan", id, `${input.title} ${input.goal}`, input.now);
    // Every plan owns its finish record from the same transaction. A plan
    // without one is never a valid plan, so there is no lazy special case.
    ensurePlanFinish(db, id, input.now);
    refreshReadySteps(db, id, input.now);
    audit(db, input.now, input.author ?? "system", "plan.created", "plan", id, undefined, { title: input.title });
    return mustExist(getPlan(db, id), "row");
  });
}

/**
 * Adds a step to an active plan at its current version, so Conductor can hand
 * the agent more work without a person (a failed final check becomes a repair
 * step). The caller owns the transaction.
 */
export function addPlanStep(
  db: Database,
  input: {
    readonly planId: string;
    readonly key: string;
    readonly title: string;
    readonly description: string;
    readonly acceptance: unknown;
    readonly model?: string | null;
    readonly now: number;
  },
): StepRow {
  const plan = getPlan(db, input.planId);
  if (!plan) throw new ConductorError("not_found", `plan ${input.planId}`);
  const stepId = ulid();
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json,
       status, priority, max_attempts, attempt_count, model, runtime, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '[]', 'pending', 0, 3, 0, ?, NULL, ?, ?)`,
  ).run(
    stepId,
    plan.id,
    plan.version,
    input.key,
    input.title,
    input.description,
    toJson(input.acceptance),
    input.model ?? null,
    input.now,
    input.now,
  );
  indexFor(db, "step", stepId, `${input.title} ${input.description}`, input.now);
  refreshReadySteps(db, plan.id, input.now);
  return mustExist(getStep(db, stepId), "row");
}

/** A draft starts in one move: there is no moment in between for a crash to leave it in. */
export function submitPlan(db: Database, planId: string, now: number): PlanRow {
  return tx(db, () => {
    const ok = transition(db, "plans", planId, ["draft"], "awaiting_approval", {}, now);
    if (!ok) throw new ConductorError("conflict", "plan is not a draft");
    audit(db, now, "system", "plan.submitted", "plan", planId);
    return activatePlan(db, planId, now);
  });
}

/**
 * A plan an older version left between submitted and started. Nobody is asked
 * to approve a plan, so it is a draft again and is picked up like any other.
 */
export function recoverSubmittedPlans(db: Database, now: number): number {
  const stuckPlans = checkedRows(
    idRowSchema,
    db
      .query(
        `SELECT id FROM plans WHERE status = 'awaiting_approval'
           AND NOT EXISTS (SELECT 1 FROM approvals WHERE plan_id = plans.id AND status = 'pending')`,
      )
      .all(),
  );
  for (const { id } of stuckPlans) {
    transition(db, "plans", id, ["awaiting_approval"], "draft", {}, now);
    audit(db, now, "system", "plan.submission_recovered", "plan", id);
  }
  return stuckPlans.length;
}

export function activatePlan(db: Database, planId: string, now: number): PlanRow {
  const ok = transition(db, "plans", planId, ["awaiting_approval", "paused"], "active", {}, now);
  if (!ok) throw new ConductorError("conflict", "plan cannot be activated from its current state");
  refreshReadySteps(db, planId, now);
  audit(db, now, "system", "plan.activated", "plan", planId);
  return mustExist(getPlan(db, planId), "row");
}

export function pausePlan(db: Database, planId: string, now: number, reason?: string): PlanRow {
  transition(db, "plans", planId, ["active"], "paused", {}, now);
  audit(db, now, "system", "plan.paused", "plan", planId, undefined, { reason });
  return mustExist(getPlan(db, planId), "row");
}

export function resumePlan(db: Database, planId: string, now: number): PlanRow {
  const ok = transition(db, "plans", planId, ["paused"], "active", {}, now);
  if (!ok) throw new ConductorError("conflict", "plan is not paused");
  refreshReadySteps(db, planId, now);
  audit(db, now, "system", "plan.resumed", "plan", planId);
  return mustExist(getPlan(db, planId), "row");
}

export function cancelPlan(db: Database, planId: string, now: number, reason?: string): PlanRow {
  return tx(db, () => {
    transition(
      db,
      "plans",
      planId,
      ["draft", "awaiting_approval", "active", "paused", "blocked"],
      "cancelled",
      {},
      now,
    );
    for (const step of getPlanSteps(db, planId)) {
      if (["pending", "ready", "running", "verifying", "repairing"].includes(step.status)) {
        transition(db, "steps", step.id, [step.status], "cancelled", {}, now);
      }
    }
    db.query(
      "UPDATE runs SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE step_id IN (SELECT id FROM steps WHERE plan_id = ?) AND status IN ('queued','running','uncertain')",
    ).run(now, now, planId);
    // A pending approval for a cancelled plan can never be acted on.
    db.query("UPDATE approvals SET status = 'cancelled', updated_at = ? WHERE plan_id = ? AND status = 'pending'").run(
      now,
      planId,
    );
    audit(db, now, "system", "plan.cancelled", "plan", planId, undefined, { reason });
    return mustExist(getPlan(db, planId), "row");
  });
}

/**
 * Ends steps that are not done, so the plan finishes with what is. What an
 * agent is writing for them right now is dropped.
 */
export function cancelSteps(db: Database, steps: readonly StepRow[], now: number, reason: string): void {
  tx(db, () => {
    for (const step of steps) {
      if (step.status === "done" || step.status === "cancelled") continue;
      transition(db, "steps", step.id, [step.status], "cancelled", {}, now);
      db.query(
        "UPDATE runs SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE step_id = ? AND status IN ('queued','running','uncertain')",
      ).run(now, now, step.id);
      audit(db, now, "system", "step.cancelled", "step", step.id, undefined, { reason });
    }
    for (const planId of new Set(steps.map((step) => step.plan_id))) refreshReadySteps(db, planId, now);
  });
}

export function setFinalCheckStatus(
  db: Database,
  planId: string,
  status: "pending" | "passed" | "failed",
  now: number,
): void {
  db.query("UPDATE plans SET final_check_status = ?, updated_at = ? WHERE id = ?").run(status, now, planId);
}

/** Sends a plan that counts as checked through its final check again, for a commit nobody here has judged. */
export function requestFinalCheck(db: Database, planId: string, commit: string, now: number): void {
  tx(db, () => {
    db.query(
      `UPDATE plans SET final_check_status = 'pending', final_check_next_retry_at = NULL, updated_at = ? WHERE id = ?`,
    ).run(now, planId);
    audit(db, now, "system", "plan.final_check_repeated", "plan", planId, undefined, { commit });
  });
}

// --------------------------------------------------------------------- steps

export function blockStep(db: Database, stepId: string, now: number, reason?: string): StepRow {
  const step = getStep(db, stepId);
  if (!step) throw new ConductorError("not_found", `step ${stepId}`);
  const ok = transition(
    db,
    "steps",
    stepId,
    ["pending", "ready", "running", "verifying", "repairing"],
    "blocked",
    {},
    now,
  );
  if (!ok) throw new ConductorError("conflict", `step is ${step.status}`);
  audit(db, now, "system", "step.blocked", "step", stepId, undefined, { reason });
  return mustExist(getStep(db, stepId), "row");
}

export function unblockStep(db: Database, stepId: string, now: number): StepRow {
  const ok = transition(db, "steps", stepId, ["blocked"], "ready", {}, now);
  if (!ok) throw new ConductorError("conflict", "step is not blocked");
  const step = mustExist(getStep(db, stepId), "row");
  // Unblocking after an external outage must give the step a chance to run:
  // without one more attempt, "ready" would still be undispatchable.
  db.query(
    "UPDATE steps SET max_attempts = CASE WHEN attempt_count >= max_attempts THEN attempt_count + 1 ELSE max_attempts END WHERE id = ?",
  ).run(stepId);
  // A plan blocked only by this step must come back to life, or the ready step
  // can never dispatch.
  const stillBlocked = mustExist(
    checkedRow(
      countRowSchema,
      db
        .query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ? AND plan_version = ? AND status = 'blocked'")
        .get(step.plan_id, step.plan_version),
    ),
    "row",
  );
  if (stillBlocked.n === 0) {
    transition(db, "plans", step.plan_id, ["blocked"], "active", {}, now);
  }
  audit(db, now, "system", "step.unblocked", "step", stepId);
  return step;
}

// ---------------------------------------------------------------------- runs
