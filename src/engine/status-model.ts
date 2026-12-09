import type { Database } from "bun:sqlite";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import { getPlanSteps } from "#src/capabilities/plans/adapters/plan-repository.ts";
import type { FinishStatus, StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { assertStepBound, getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { finishDetail } from "#src/engine/status-finish.ts";
import { parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

/**
 * The one plan and step view every status surface reads. The card, the status
 * command, the plan document and the MCP status render this; no surface builds
 * a second plan shape. Times and results come from the latest run, truth comes
 * from the engine's step binding, and the finish comes from its record.
 */

export type StepTruth = "proven" | "unproven" | "none";
export type StepCheck = "checked" | "mixed" | "unchecked" | "warning";

export interface StatusStep {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly status: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly durationMs: number | null;
  readonly commit: string | null;
  readonly evidence: string | null;
  readonly isNoCodeChange: boolean;
  readonly blockedReason: string | null;
  readonly dependsOn: readonly string[];
  readonly truth: StepTruth;
  readonly check: StepCheck;
  readonly acceptance: string | null;
}

export interface StatusFinishError {
  readonly check: string;
  readonly owner: string;
  readonly reason: string | null;
  readonly at: number | null;
}

export interface StatusFinishPullRequest {
  readonly number: number | null;
  readonly url: string | null;
  readonly headSha: string | null;
  readonly state: string | null;
}

export interface StatusFinishGate {
  readonly status: string | null;
  readonly runUrl: string | null;
  readonly startedAt: number | null;
}

export interface StatusPlan {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly finalCheck: string;
  readonly branch: string | null;
  readonly currentStep: string | null;
  readonly currentStatus: string | null;
  readonly currentStepId: string | null;
  readonly doneSteps: number;
  readonly totalSteps: number;
  readonly finishStatus: FinishStatus;
  readonly finishError: StatusFinishError | null;
  readonly finishStartedAt: number | null;
  readonly finishWaitingReason: string | null;
  readonly finishNextRetryAt: number | null;
  readonly finishPullRequest: StatusFinishPullRequest | null;
  readonly finishGate: StatusFinishGate | null;
  readonly finishDetail: string;
  readonly mergeCommit: string | null;
  readonly mergedAt: number | null;
  readonly branchDeletedAt: number | null;
  readonly steps: readonly StatusStep[];
}

interface CurrentStep {
  readonly id: string;
  readonly key: string;
  readonly status: string;
}

interface PlanViewRow {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly version: number;
  readonly final_check_status: string;
  readonly branch: string | null;
  readonly finish_status: FinishStatus;
  readonly finish_error_json: string | null;
  readonly finish_started_at: number | null;
  readonly finish_waiting_reason: string | null;
  readonly finish_next_retry_at: number | null;
  readonly finish_pr_json: string | null;
  readonly finish_gate_json: string | null;
  readonly finish_merge_commit: string | null;
  readonly finish_merged_at: number | null;
  readonly finish_branch_deleted_at: number | null;
}

const PLAN_VIEW_FIELDS = `p.id, p.title, p.status, p.version, p.final_check_status, p.branch,
  f.finish_status, f.finish_error_json, f.finish_started_at, f.finish_waiting_reason,
  f.finish_next_retry_at, f.finish_pr_json, f.finish_gate_json, f.finish_merge_commit,
  f.finish_merged_at, f.finish_branch_deleted_at`;

const PLAN_VIEW_FROM = "FROM plans p JOIN plan_finish f ON f.plan_id = p.id";

function currentStep(db: Database, planId: string, version: number): CurrentStep | null {
  return rowOf<CurrentStep>(
    db
      .query(
        `SELECT id, key, status FROM steps WHERE plan_id = ? AND plan_version = ?
         ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'verifying' THEN 1 WHEN 'ready' THEN 2
                              WHEN 'blocked' THEN 3 WHEN 'repairing' THEN 4 ELSE 5 END, priority DESC, created_at
         LIMIT 1`,
      )
      .get(planId, version),
  );
}

function stepView(db: Database, step: StepRow): StatusStep {
  const run = getLatestRunForStep(db, step.id);
  const isDriftStep = step.status === "unverified" || step.status === "stale";
  const binding = step.status === "done" || isDriftStep ? assertStepBound(db, step.id) : null;
  const truth: StepTruth = isDriftStep
    ? "unproven"
    : step.status === "done" && binding?.bound === true
      ? "proven"
      : step.status === "done"
        ? "unproven"
        : "none";
  const check: StepCheck =
    truth === "proven"
      ? "checked"
      : truth === "unproven"
        ? "warning"
        : step.status === "running" || step.status === "verifying"
          ? "mixed"
          : step.status === "blocked" || step.status === "unverified" || step.status === "stale"
            ? "warning"
            : "unchecked";
  const gate = step.dispatch_blocked_json
    ? parseJson<{ gate?: string; detail?: string }>(step.dispatch_blocked_json, {})
    : null;
  const gateReason = [gate?.gate, gate?.detail].filter((entry) => typeof entry === "string" && entry.length > 0);
  const blockedReason =
    (gateReason.length > 0 ? gateReason.join(": ") : null) ??
    step.stale_reason ??
    (truth === "unproven" ? (binding?.reason ?? "not proven") : null);
  const acceptance = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []).find(
    (criterion): criterion is Extract<AcceptanceCriterion, { kind: "command" }> => criterion.kind === "command",
  );
  const startedAt = run?.started_at ?? null;
  const endedAt = run?.ended_at ?? null;
  return {
    id: step.id,
    key: step.key,
    title: step.title,
    status: step.status,
    attempt: step.attempt_count,
    maxAttempts: step.max_attempts,
    startedAt,
    endedAt,
    durationMs: startedAt !== null && endedAt !== null ? endedAt - startedAt : null,
    commit: run?.result_commit ?? null,
    evidence: run?.evidence_path ?? run?.evidence_hash ?? null,
    isNoCodeChange: (run?.no_code_change ?? 0) === 1,
    blockedReason,
    dependsOn: parseJson<string[]>(step.depends_on_json, []),
    truth,
    check,
    acceptance: acceptance?.command ?? null,
  };
}

function finishError(json: string | null): StatusFinishError | null {
  if (!json) return null;
  const parsed = parseJson<{ check?: string; owner?: string; reason?: string; at?: number }>(json, {});
  return {
    check: parsed.check ?? "finish",
    owner: parsed.owner ?? "owner",
    reason: parsed.reason ?? null,
    at: typeof parsed.at === "number" ? parsed.at : null,
  };
}

function finishPullRequest(json: string | null): StatusFinishPullRequest | null {
  if (!json) return null;
  const parsed = parseJson<{ number?: number; url?: string; headSha?: string; state?: string }>(json, {});
  return {
    number: typeof parsed.number === "number" ? parsed.number : null,
    url: parsed.url ?? null,
    headSha: parsed.headSha ?? null,
    state: parsed.state ?? null,
  };
}

function finishGate(json: string | null): StatusFinishGate | null {
  if (!json) return null;
  const parsed = parseJson<{ status?: string; runUrl?: string; startedAt?: number }>(json, {});
  return {
    status: parsed.status ?? null,
    runUrl: parsed.runUrl ?? null,
    startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : null,
  };
}

function buildPlan(db: Database, plan: PlanViewRow): StatusPlan {
  const steps = getPlanSteps(db, plan.id, plan.version);
  const step = currentStep(db, plan.id, plan.version);
  const stepRows = steps.map((entry) => stepView(db, entry));
  const currentRow = step ? stepRows.find((entry) => entry.id === step.id) : undefined;
  const error = finishError(plan.finish_error_json);
  const pullRequest = finishPullRequest(plan.finish_pr_json);
  const gate = finishGate(plan.finish_gate_json);
  return {
    id: plan.id,
    title: plan.title,
    status: plan.status,
    finalCheck: plan.final_check_status,
    branch: plan.branch,
    currentStep: step?.key ?? null,
    currentStatus: step?.status ?? null,
    currentStepId: step?.id ?? null,
    doneSteps: steps.filter((entry) => entry.status === "done").length,
    totalSteps: steps.length,
    finishStatus: plan.finish_status,
    finishError: error,
    finishStartedAt: plan.finish_started_at,
    finishWaitingReason: plan.finish_waiting_reason,
    finishNextRetryAt: plan.finish_next_retry_at,
    finishPullRequest: pullRequest,
    finishGate: gate,
    finishDetail: finishDetail({
      planStatus: plan.status,
      finishStatus: plan.finish_status,
      error,
      pullRequest,
      gateStartedAt: gate?.startedAt ?? null,
      startedAt: plan.finish_started_at,
      mergeCommit: plan.finish_merge_commit,
      currentKey: step?.key ?? null,
      currentStatus: step?.status ?? null,
      currentReason: currentRow?.blockedReason ?? null,
    }),
    mergeCommit: plan.finish_merge_commit,
    mergedAt: plan.finish_merged_at,
    branchDeletedAt: plan.finish_branch_deleted_at,
    steps: stepRows,
  };
}

/** One plan by id, in the same shape as the plan set. */
export function statusPlan(db: Database, planId: string): StatusPlan | null {
  const plan = rowOf<PlanViewRow>(db.query(`SELECT ${PLAN_VIEW_FIELDS} ${PLAN_VIEW_FROM} WHERE p.id = ?`).get(planId));
  return plan ? buildPlan(db, plan) : null;
}

/**
 * The plan set the status surfaces share: active and paused plans, plus blocked
 * plans touched in the last day. Each plan carries its ordered steps and finish.
 */
export function statusPlans(db: Database, now: number, limit = 6): StatusPlan[] {
  return rowsOf<PlanViewRow>(
    db
      .query(
        `SELECT ${PLAN_VIEW_FIELDS} ${PLAN_VIEW_FROM}
         WHERE p.status IN ('active','paused')
            OR (p.status = 'blocked' AND p.updated_at > ?)
         ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END,
                  p.updated_at DESC LIMIT ?`,
      )
      .all(now - 24 * 60 * 60_000, limit),
  ).map((plan) => buildPlan(db, plan));
}

/** One line for the plan document and the card, from the same state. */
export function finishLine(plan: StatusPlan): string {
  const pr = plan.finishPullRequest ? ` PR #${plan.finishPullRequest.number ?? 0}` : "";
  if (plan.finishStatus === "merged") {
    return `merged ${plan.mergeCommit ?? "the pull request"}${pr}, branch deleted`;
  }
  if (plan.finishStatus === "waiting") return `waiting on${pr || " the pull request"} gate`;
  if (plan.finishStatus === "pending") return `opening${pr || " the pull request"}`;
  if (plan.finishStatus === "failed") {
    return `failed at ${plan.finishError?.check ?? "the finish"}, ${plan.finishError?.owner ?? "owner"} must fix`;
  }
  return "after the final check";
}
