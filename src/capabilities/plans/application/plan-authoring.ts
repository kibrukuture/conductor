import { lintStepAcceptance } from "#src/agent/acceptance.ts";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { ensureDogfoodEvidence } from "#src/capabilities/plans/application/evidence/dogfood-evidence.ts";
import { ensureResearchEvidence } from "#src/capabilities/plans/application/evidence/research-evidence.ts";
import { ensureRecordingEvidence } from "#src/capabilities/plans/application/evidence/step-evidence.ts";
import { ensureVisualEvidence } from "#src/capabilities/plans/application/evidence/visual-evidence.ts";
import {
  APPROACH_FILE,
  APPROACH_STEP_KEY,
  type PlanLifecycleHost,
} from "#src/capabilities/plans/application/plan-host.ts";
import { keptStepKeyList } from "#src/capabilities/plans/application/version/plan-version.ts";
import { ensurePlanBranch } from "#src/capabilities/truth/index.ts";
import { audit, createPlan as createPlanRow, indexFor, refreshReadySteps, transition } from "#src/engine/domain.ts";
import type { PlanRow, StepInput } from "#src/engine/rows.ts";
import { getPlan, getPlanSteps, getSession, validatePlanSteps } from "#src/engine/store.ts";
import { ConductorError, mustExist, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { includeRepoGate } from "#src/shared/gates.ts";

export function updatePlan(
  host: PlanLifecycleHost,
  planId: string,
  input: { title?: string | undefined; goal?: string | undefined; steps: StepInput[]; reason?: string | undefined },
  actor: string,
): PlanRow {
  const now = host.now;
  return tx(host.db, () => {
    const plan = getPlan(host.db, planId);
    if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
    const canRevisePlan =
      plan.status === "draft" ||
      plan.status === "awaiting_approval" ||
      plan.status === "active" ||
      plan.status === "blocked" ||
      plan.status === "paused";
    if (!canRevisePlan) {
      throw new ConductorError(
        "conflict",
        `plan ${planId} is ${plan.status}; only a draft, awaiting, active, blocked or paused plan can be updated`,
      );
    }
    const canUpdateVersion = plan.status === "active" || plan.status === "blocked" || plan.status === "paused";
    // A revision cancels prior-version blocked steps and can reopen a blocked
    // plan. That erases the blocker the Steward is waiting on, so it needs a
    // recorded reason. An already cancelled step is not a blocker and needs none.
    const blockedStepList = getPlanSteps(host.db, planId).filter((step) => step.status === "blocked");
    if (blockedStepList.length > 0 && (input.reason ?? "").trim() === "") {
      throw new ConductorError(
        "policy_denied",
        `plan ${planId} has blocked steps; record a reason or cancel the blocker before revising`,
        { blockedKeys: blockedStepList.map((step) => step.key) },
      );
    }
    const withEvidence = ensureRecordingEvidence(
      ensureDogfoodEvidence(
        ensureResearchEvidence(
          ensureVisualEvidence(input.steps, host.config.policy.requireVisualEvidence),
          host.config.policy.requireResearchEvidence,
        ),
        host.config.policy.requireDogfood,
      ),
      true,
    );
    // A done step is proved history: the new version may depend on its key but
    // never re-opens it, so the run binding and the truth chain stay intact.
    const versionRow = rowOf<{ diff_json: string | null }>(
      host.db.query("SELECT diff_json FROM plan_versions WHERE plan_id = ? AND version = ?").get(planId, plan.version),
    );
    const doneKeys = new Set([
      ...getPlanSteps(host.db, planId)
        .filter((step) => step.status === "done")
        .map((step) => step.key),
      ...keptStepKeyList(versionRow?.diff_json ?? null),
    ]);
    validatePlanSteps(withEvidence, doneKeys);
    if (canUpdateVersion && (withEvidence.length < 1 || withEvidence.length > 3)) {
      throw new ConductorError(
        "invalid_input",
        `a version slice carries one to three steps, received ${withEvidence.length}`,
      );
    }
    for (const step of withEvidence) {
      if (doneKeys.has(step.key)) {
        throw new ConductorError("invalid_input", `step ${step.key} is already done; a version cannot redefine it`);
      }
    }
    const version = plan.version + 1;
    host.db
      .query(
        `UPDATE plans SET version = ?, title = ?, goal = ?, final_check_status = 'pending',
           final_check_kind = NULL, final_check_attempts = 0, final_check_next_retry_at = NULL,
           final_check_head = NULL, final_check_output_hash = NULL, updated_at = ? WHERE id = ?`,
      )
      .run(version, input.title ?? plan.title, input.goal ?? plan.goal, now, planId);
    // A superseded version must not stay dispatchable: the current version is
    // the only authoritative step chain. Running steps finish first.
    host.db
      .query(
        "UPDATE steps SET status = 'cancelled', updated_at = ? WHERE plan_id = ? AND plan_version < ? AND status IN ('pending','ready','blocked','repairing')",
      )
      .run(now, planId, version);
    for (const step of withEvidence) {
      const stepId = ulid();
      host.db
        .query(
          `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json,
           status, priority, max_attempts, attempt_count, model, runtime, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?, ?)`,
        )
        .run(
          stepId,
          planId,
          version,
          step.key,
          step.title,
          step.description,
          toJson(step.acceptance ?? []),
          toJson(step.dependsOn ?? []),
          step.priority ?? 0,
          step.maxAttempts ?? 3,
          step.model ?? null,
          step.runtime ?? null,
          now,
          now,
        );
      indexFor(host.db, "step", stepId, `${step.title} ${step.description}`, now);
    }
    indexFor(host.db, "plan", planId, `${input.title ?? plan.title} ${input.goal ?? plan.goal}`, now);
    host.db
      .query(
        "INSERT INTO plan_versions (id, plan_id, version, diff_json, author, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        ulid(),
        planId,
        version,
        toJson({ ...input, steps: withEvidence, kept: [...doneKeys] }),
        actor,
        input.reason ?? "plan update",
        now,
        now,
      );
    refreshReadySteps(host.db, planId, now);
    if (plan.status === "blocked") {
      transition(host.db, "plans", planId, ["blocked"], "active", {}, now);
    }
    audit(host.db, now, actor, "plan.updated", "plan", planId, undefined, {
      version,
      reason: input.reason ?? null,
    });
    return mustExist(getPlan(host.db, planId), "row");
  });
}

export function createPlan(
  host: PlanLifecycleHost,
  input: {
    sessionId: string;
    title: string;
    goal: string;
    steps: StepInput[];
    finish?: { status?: string | undefined } | undefined;
    author?: string | undefined;
    finalCheck?: AcceptanceCriterion[] | undefined;
    requireApproach?: boolean | undefined;
    campaignId?: string | null | undefined;
    contractKey?: string | null | undefined;
    surfaces?: readonly string[] | undefined;
    outcome?: string | undefined;
  },
): PlanRow {
  const session = getSession(host.db, input.sessionId);
  if (!session) throw new ConductorError("not_found", `session ${input.sessionId}`);
  if (!session.attached_at || session.detached_at) {
    throw new ConductorError("policy_denied", "session is not attached; accept the plan approval first");
  }
  if (input.finish?.status !== undefined && input.finish.status !== "none") {
    throw new ConductorError(
      "invalid_input",
      `the finish is engine-owned; a planner may only declare status none, received ${input.finish.status}`,
    );
  }
  const withEvidence = ensureRecordingEvidence(
    ensureDogfoodEvidence(
      ensureResearchEvidence(
        ensureVisualEvidence(input.steps, host.config.policy.requireVisualEvidence),
        host.config.policy.requireResearchEvidence,
      ),
      host.config.policy.requireDogfood,
    ),
    true,
  );
  if (host.config.policy.requireStrongAcceptance) {
    for (const step of withEvidence) {
      const lint = lintStepAcceptance(
        { description: `${step.key} ${step.title} ${step.description}`, acceptance: step.acceptance },
        { requireNegative: true },
      );
      if (lint.level === "warn") {
        throw new ConductorError("invalid_input", `step ${step.key} has weak acceptance criteria`, lint.findings);
      }
    }
  }
  const requireApproach = input.requireApproach ?? host.config.policy.requireApproach;
  const steps: StepInput[] = requireApproach
    ? [
        {
          key: APPROACH_STEP_KEY,
          title: "Write the approach",
          description:
            "Before any code, write a short approach: what you will change, in what order, and how you will prove it. Write it to .conductor/approach.md. Do not modify source files in this step.",
          acceptance: [{ kind: "file", path: APPROACH_FILE, exists: true }],
        },
        ...withEvidence.map((step) => ({
          ...step,
          dependsOn: [...new Set([APPROACH_STEP_KEY, ...(step.dependsOn ?? [])])],
        })),
      ]
    : withEvidence;
  const finalCheck = includeRepoGate(input.finalCheck ?? [], host.config.policy.repoGateCommand);
  return tx(host.db, () => {
    const created = createPlanRow(host.db, {
      sessionId: input.sessionId,
      title: input.title,
      goal: input.goal,
      steps,
      finalCheck,
      campaignId: input.campaignId ?? null,
      contractKey: input.contractKey ?? null,
      surfaces: input.surfaces ?? [],
      outcome: input.outcome ?? null,
      author: input.author ?? "system",
      now: host.now,
    });
    attachPlanBranch(host, created.id);
    return mustExist(getPlan(host.db, created.id), "row");
  });
}

/**
 * Records `conductor/<planId>` from master before the plan can dispatch. A
 * workspace outside a repository records the name without a base; landing
 * refuses until the base exists. A repository that cannot place the plan on
 * master is refused here, before the plan can run.
 */
export function attachPlanBranch(host: PlanLifecycleHost, planId: string): void {
  if (!host.workspaceRoot) return;
  const state = ensurePlanBranch({ db: host.db, root: host.workspaceRoot, planId, now: host.now });
  if (state.isRepo && (!state.branch || !state.baseCommit)) {
    throw new ConductorError(
      "policy_denied",
      `plan ${planId} needs branch ${state.branch} and a base from master in this repository`,
    );
  }
}

/**
 * Names the gate a freshly activated plan is waiting on. The runtime-busy
 * gate needs network I/O and is checked by dispatch itself; every local gate
 * (kill switch, session, lease, budget, concurrency) is checked here.
 */
