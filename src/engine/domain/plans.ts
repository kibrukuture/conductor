import type { Database } from "bun:sqlite";
import { getPlan, getPlanSteps, getStep } from "#src/capabilities/plans/adapters/plan-repository.ts";
import { validatePlanSteps } from "#src/capabilities/plans/application/validate-plan.ts";
import type { PlanRow, PlanStatus, StepInput, StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { audit, transition } from "#src/engine/domain/audit.ts";
import { advancePlanReadiness, refreshReadySteps } from "#src/engine/domain/plan-readiness.ts";
import { indexFor } from "#src/engine/domain/search.ts";
import { ConductorError, mustExist, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export function createPlan(
  db: Database,
  input: {
    sessionId: string;
    title: string;
    goal: string;
    steps: StepInput[];
    budgetId?: string | null | undefined;
    finalCheck?: unknown[] | null | undefined;
    parentPlanId?: string | null | undefined;
    parentStepId?: string | null | undefined;
    author?: string | undefined;
    reason?: string | undefined;
    now: number;
  },
): PlanRow {
  return tx(db, () => {
    validatePlanSteps(input.steps);
    const id = ulid();
    const finalCheck = input.finalCheck && input.finalCheck.length > 0 ? toJson(input.finalCheck) : null;
    db.query(
      `INSERT INTO plans (id, session_id, version, title, goal, status, budget_id, parent_plan_id, parent_step_id, final_check_json, final_check_status, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.sessionId,
      input.title,
      input.goal,
      input.budgetId ?? null,
      input.parentPlanId ?? null,
      input.parentStepId ?? null,
      finalCheck,
      finalCheck ? "pending" : "none",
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
           status, priority, max_attempts, attempt_count, model, runtime, delegate_json, verifier_json, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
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
        step.delegate ? toJson(step.delegate) : null,
        step.verifyWith ? toJson(step.verifyWith) : null,
        input.now,
        input.now,
      );
      indexFor(db, "step", stepId, `${step.title} ${step.description}`, input.now);
    }
    indexFor(db, "plan", id, `${input.title} ${input.goal}`, input.now);
    refreshReadySteps(db, id, input.now);
    audit(db, input.now, input.author ?? "system", "plan.created", "plan", id, undefined, { title: input.title });
    return mustExist(getPlan(db, id), "row");
  });
}

export function submitPlan(db: Database, planId: string, now: number): PlanRow {
  const ok = transition(db, "plans", planId, ["draft"], "awaiting_approval", {}, now);
  if (!ok) throw new ConductorError("conflict", "plan is not a draft");
  audit(db, now, "system", "plan.submitted", "plan", planId);
  return mustExist(getPlan(db, planId), "row");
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

export function evaluatePlan(
  db: Database,
  planId: string,
  now: number,
  options: { blockOnBlocked?: boolean } = {},
): PlanStatus {
  return tx(db, () => {
    const plan = getPlan(db, planId);
    if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
    const steps = getPlanSteps(db, planId);
    // Waiting on an unfinished dependency is queue state, not a failure; only
    // a real block (gate, dispatch refusal) may hold the whole plan back.
    const blocked = steps.filter((s) => s.status === "blocked" && s.stale_reason !== "dependency_stale");
    const driftList = steps.filter((s) => s.status === "unverified" || s.status === "stale");
    const unfinished = steps.filter((s) =>
      ["pending", "ready", "running", "verifying", "repairing"].includes(s.status),
    );
    if ((blocked.length > 0 || driftList.length > 0) && options.blockOnBlocked !== false) {
      // A done plan with an unverified or stale step is no longer done.
      transition(db, "plans", planId, ["active", "done"], "blocked", {}, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    // Drift-caused blocking is temporary; a failed final gate is not.
    if (plan.status === "blocked" && plan.final_check_status !== "failed" && unfinished.length > 0) {
      transition(db, "plans", planId, ["blocked"], "active", {}, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    // A plan with an unrun or failed final gate is not done, even when every step is.
    // Nor is it done before its branch has a recorded merge.
    const isGatePending = plan.final_check_status === "pending";
    const hasGateFailed = plan.final_check_status === "failed";
    if (
      !isGatePending &&
      !hasGateFailed &&
      unfinished.length === 0 &&
      blocked.length === 0 &&
      steps.every((s) => s.status === "done" || s.status === "cancelled") &&
      (plan.base_commit === null || hasMergeEvent(db, planId))
    ) {
      transition(db, "plans", planId, ["active", "blocked", "paused"], "done", { completed_at: now }, now);
      return mustExist(getPlan(db, planId), "row").status;
    }
    return plan.status;
  });
}

/** A done plan is proved only by the merge event finish records. */
export function hasMergeEvent(db: Database, planId: string): boolean {
  const mergeEvent = db
    .query(
      "SELECT id FROM truth_events WHERE event = 'plan.merged' AND json_extract(payload_json, '$.planId') = ? LIMIT 1",
    )
    .get(planId);
  return mergeEvent !== null;
}

export function setFinalCheckStatus(
  db: Database,
  planId: string,
  status: "pending" | "passed" | "failed",
  now: number,
): void {
  db.query("UPDATE plans SET final_check_status = ?, updated_at = ? WHERE id = ?").run(status, now, planId);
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
    rowOf<{ n: number }>(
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

export function completeStepManually(db: Database, stepId: string, now: number): StepRow {
  const step = getStep(db, stepId);
  if (!step) throw new ConductorError("not_found", `step ${stepId}`);
  const run = rowOf<{
    no_code_change: number;
    result_commit: string | null;
    result_tree: string | null;
    changed_paths_json: string | null;
  }>(
    db
      .query(
        "SELECT no_code_change, result_commit, result_tree, changed_paths_json FROM runs WHERE step_id = ? ORDER BY attempt DESC LIMIT 1",
      )
      .get(stepId),
  );
  if (run && !(run.no_code_change === 1 || (run.result_commit && run.result_tree && run.changed_paths_json !== null))) {
    throw new ConductorError("conflict", `step ${stepId} has a run with no commit binding`);
  }
  const ok = transition(
    db,
    "steps",
    stepId,
    ["pending", "ready", "running", "verifying", "repairing", "blocked"],
    "done",
    {},
    now,
  );
  if (!ok) throw new ConductorError("conflict", `step is ${step.status}`);
  db.query(
    "UPDATE runs SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE step_id = ? AND status IN ('queued','running','uncertain')",
  ).run(now, now, stepId);
  advancePlanReadiness(db, step.plan_id, now);
  evaluatePlan(db, step.plan_id, now);
  audit(db, now, "system", "step.done_manually", "step", stepId);
  return mustExist(getStep(db, stepId), "row");
}

// ---------------------------------------------------------------------- runs
