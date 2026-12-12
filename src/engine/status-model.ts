import type { Database } from "bun:sqlite";
import { storedAcceptance } from "#src/agent/acceptance.ts";
import { getPlanSteps } from "#src/capabilities/plans/adapters/plan-repository.ts";
import { FINISH_STATUS_LIST, type FinishStatus, type StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { assertStepBound, getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import {
  finishSummary,
  type StatusFinishError,
  type StatusFinishGate,
  type StatusFinishPullRequest,
  type StatusFinishSummary,
} from "#src/engine/status-finish.ts";

export type {
  StatusFinishError,
  StatusFinishGate,
  StatusFinishPullRequest,
  StatusFinishSummary,
} from "#src/engine/status-finish.ts";

import { z } from "zod";
import { checkedJson, checkedRow, checkedRows, jsonOr, textListSchema } from "#src/shared/schema.ts";

const blockedGateSchema = z.object({ gate: z.string().nullish(), detail: z.string().nullish() });

const finishErrorSchema = z.object({
  check: z.string().nullish(),
  owner: z.string().nullish(),
  reason: z.string().nullish(),
  at: z.number().nullish(),
});

const finishPullRequestSchema = z.object({
  number: z.number().nullish(),
  url: z.string().nullish(),
  headSha: z.string().nullish(),
  state: z.string().nullish(),
});

const finishGateSchema = z.object({
  status: z.string().nullish(),
  runUrl: z.string().nullish(),
  startedAt: z.number().nullish(),
});

const stepViewRowSchema = z.object({ reason: z.string() });

const statusDraftsRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  priority: z.number(),
  priority_reason: z.string().nullable(),
  created_at: z.number(),
  branch: z.string().nullable(),
  base_commit: z.string().nullable(),
  queue_rank: z.number(),
  step_count: z.number(),
  version: z.number(),
});

const draftStepRowSchema = z.object({
  key: z.string(),
  title: z.string(),
  description: z.string(),
  acceptance_json: z.string(),
  depends_on_json: z.string(),
});

/**
 * The one plan and step view every status surface reads. The card, the status
 * command, the plan summary and the MCP status render this; no surface builds
 * a second plan shape. Times and results come from the latest run, truth comes
 * from the engine's step binding, and the finish comes from its record.
 */

export type StepTruth = "proven" | "unproven" | "none";
export type StepCheck = "checked" | "mixed" | "unchecked" | "warning";
const STAGE_NAME_LIST = ["final_check", "pr", "gate", "merge", "branch_delete", "done"] as const;
export type StageName = (typeof STAGE_NAME_LIST)[number];
const STAGE_STATUS_LIST = ["pending", "running", "passed", "failed", "waiting", "skipped"] as const;
export type StageStatus = (typeof STAGE_STATUS_LIST)[number];

export interface StatusFileChange {
  readonly path: string;
  readonly oldPath: string | null;
  readonly kind: "added" | "modified" | "deleted" | "renamed";
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly isBinary: boolean;
}

export interface StatusStage {
  readonly stage: StageName;
  readonly status: StageStatus;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly durationMs: number | null;
  readonly attempt: number;
  readonly reason: string | null;
}

export interface StatusStep {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly description: string;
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
  readonly manualReason: string | null;
  readonly dependsOn: readonly string[];
  readonly truth: StepTruth;
  readonly check: StepCheck;
  readonly acceptance: string | null;
  readonly files: readonly StatusFileChange[];
  readonly additions: number;
  readonly deletions: number;
  readonly fileCount: number;
}

export interface StatusDraftStep {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly acceptance: string | null;
  readonly dependsOn: readonly string[];
}

export interface StatusDraft {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly queueRank: number;
  readonly priority: number;
  readonly priorityReason: string | null;
  readonly createdAt: number;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  readonly stepCount: number;
  readonly steps: readonly StatusDraftStep[];
}

export interface StatusPlan {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly status: string;
  readonly priority: number;
  readonly priorityReason: string | null;
  readonly createdAt: number;
  readonly finalCheck: string;
  readonly branch: string | null;
  readonly baseCommit: string | null;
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
  readonly finish: StatusFinishSummary;
  readonly mergeCommit: string | null;
  readonly mergedAt: number | null;
  readonly branchDeletedAt: number | null;
  readonly stages: readonly StatusStage[];
  readonly steps: readonly StatusStep[];
  readonly additions: number;
  readonly deletions: number;
  readonly fileCount: number;
}

const currentStepSchema = z.object({ id: z.string(), key: z.string(), status: z.string() });

type CurrentStep = z.infer<typeof currentStepSchema>;

const planViewRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  status: z.string(),
  version: z.number(),
  priority: z.number(),
  priority_reason: z.string().nullable(),
  created_at: z.number(),
  final_check_status: z.string(),
  branch: z.string().nullable(),
  base_commit: z.string().nullable(),
  finish_status: z.enum(FINISH_STATUS_LIST),
  finish_error_json: z.string().nullable(),
  finish_started_at: z.number().nullable(),
  finish_waiting_reason: z.string().nullable(),
  finish_next_retry_at: z.number().nullable(),
  finish_pr_json: z.string().nullable(),
  finish_gate_json: z.string().nullable(),
  finish_merge_commit: z.string().nullable(),
  finish_merged_at: z.number().nullable(),
  finish_branch_deleted_at: z.number().nullable(),
  completed_at: z.number().nullable(),
});
type PlanViewRow = z.infer<typeof planViewRowSchema>;

const PLAN_VIEW_FIELDS = `p.id, p.title, p.goal, p.status, p.version, p.priority, p.priority_reason, p.created_at,
  p.final_check_status, p.branch, p.base_commit, p.completed_at,
  f.finish_status, f.finish_error_json, f.finish_started_at, f.finish_waiting_reason,
  f.finish_next_retry_at, f.finish_pr_json, f.finish_gate_json, f.finish_merge_commit,
  f.finish_merged_at, f.finish_branch_deleted_at`;

const PLAN_VIEW_FROM = "FROM plans p JOIN plan_finish f ON f.plan_id = p.id";

function currentStep(db: Database, planId: string, version: number): CurrentStep | null {
  return checkedRow(
    currentStepSchema,
    db
      .query(
        `SELECT id, key, status FROM steps WHERE plan_id = ? AND plan_version = ?
           AND status IN ('running','verifying','ready','blocked','repairing','pending')
         ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'verifying' THEN 1 WHEN 'ready' THEN 2
                              WHEN 'blocked' THEN 3 WHEN 'repairing' THEN 4 ELSE 5 END, priority DESC, created_at
         LIMIT 1`,
      )
      .get(planId, version),
  );
}

const fileChangeRowSchema = z.object({
  path: z.string(),
  old_path: z.string().nullable(),
  change_kind: z.enum(["added", "modified", "deleted", "renamed"]),
  additions: z.number().nullable(),
  deletions: z.number().nullable(),
  is_binary: z.number(),
});

function fileChangesForRun(db: Database, runId: string, changedPathsJson: string | null): StatusFileChange[] {
  const rows = checkedRows(
    fileChangeRowSchema,
    db
      .query(
        `SELECT path, old_path, change_kind, additions, deletions, is_binary
         FROM run_file_changes WHERE run_id = ? ORDER BY path`,
      )
      .all(runId),
  );
  if (rows.length > 0) {
    return rows.map((row) => ({
      path: row.path,
      oldPath: row.old_path,
      kind: row.change_kind,
      additions: row.additions,
      deletions: row.deletions,
      isBinary: row.is_binary === 1,
    }));
  }
  return checkedJson(textListSchema, changedPathsJson, []).map((path) => ({
    path,
    oldPath: null,
    kind: "modified" as const,
    additions: null,
    deletions: null,
    isBinary: false,
  }));
}

function totals(files: readonly StatusFileChange[]): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
  }
  return { additions, deletions };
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
  const gate = step.dispatch_blocked_json ? jsonOr(blockedGateSchema, step.dispatch_blocked_json, {}) : null;
  const gateReason = [gate?.gate, gate?.detail].filter((entry) => typeof entry === "string" && entry.length > 0);
  const blockedReason =
    (gateReason.length > 0 ? gateReason.join(": ") : null) ??
    step.stale_reason ??
    (truth === "unproven" ? (binding?.reason ?? "not proven") : null);
  const manualRepair = checkedRow(
    stepViewRowSchema,
    db
      .query(
        "SELECT reason FROM repairs WHERE entity_type = 'step' AND entity_id = ? AND action = 'complete' AND to_status = 'done' ORDER BY created_at DESC LIMIT 1",
      )
      .get(step.id),
  );
  const acceptance = storedAcceptance(step.acceptance_json).find((criterion) => criterion.kind === "command");
  const files = run ? fileChangesForRun(db, run.id, run.changed_paths_json) : [];
  const fileTotals = totals(files);
  const startedAt = run?.started_at ?? null;
  const endedAt = run?.ended_at ?? null;
  return {
    id: step.id,
    key: step.key,
    title: step.title,
    description: step.description,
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
    manualReason: step.status === "done" && manualRepair ? manualRepair.reason : null,
    dependsOn: checkedJson(textListSchema, step.depends_on_json, []),
    truth,
    check,
    acceptance: acceptance?.command ?? null,
    files,
    additions: fileTotals.additions,
    deletions: fileTotals.deletions,
    fileCount: files.length,
  };
}

function finishError(json: string | null): StatusFinishError | null {
  if (!json) return null;
  const parsed = jsonOr(finishErrorSchema, json, {});
  return {
    check: parsed.check ?? "finish",
    owner: parsed.owner ?? "owner",
    reason: parsed.reason ?? null,
    at: typeof parsed.at === "number" ? parsed.at : null,
  };
}

function finishPullRequest(json: string | null): StatusFinishPullRequest | null {
  if (!json) return null;
  const parsed = jsonOr(finishPullRequestSchema, json, {});
  return {
    number: typeof parsed.number === "number" ? parsed.number : null,
    url: parsed.url ?? null,
    headSha: parsed.headSha ?? null,
    state: parsed.state ?? null,
  };
}

function finishGate(json: string | null): StatusFinishGate | null {
  if (!json) return null;
  const parsed = jsonOr(finishGateSchema, json, {});
  return {
    status: parsed.status ?? null,
    runUrl: parsed.runUrl ?? null,
    startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : null,
  };
}

function stage(
  stageName: StageName,
  status: StageStatus,
  startedAt: number | null,
  endedAt: number | null,
  now: number,
  reason: string | null = null,
  attempt = 0,
): StatusStage {
  const finishedAt = endedAt ?? (status === "running" || status === "waiting" ? now : null);
  return {
    stage: stageName,
    status,
    startedAt,
    endedAt,
    durationMs: startedAt !== null && finishedAt !== null ? Math.max(0, finishedAt - startedAt) : null,
    attempt,
    reason,
  };
}

/**
 * Six finish stages in one order. A recorded stage wins. A missing stage is
 * derived only from the finish record's own timestamps, never guessed.
 */
const recordedStageRowSchema = z.object({
  stage: z.enum(STAGE_NAME_LIST),
  status: z.enum(STAGE_STATUS_LIST),
  started_at: z.number(),
  ended_at: z.number().nullable(),
  duration_ms: z.number().nullable(),
  attempt: z.number(),
  reason: z.string().nullable(),
});
function finishStages(db: Database, plan: PlanViewRow, now: number): StatusStage[] {
  const recorded = new Map<StageName, StatusStage>();
  const recordedRows = checkedRows(
    recordedStageRowSchema,
    db
      .query(
        `SELECT stage, status, started_at, ended_at, duration_ms, attempt, reason
         FROM plan_stage_events WHERE plan_id = ? ORDER BY started_at`,
      )
      .all(plan.id),
  );
  for (const row of recordedRows) {
    recorded.set(row.stage, {
      stage: row.stage,
      status: row.status === "running" ? "running" : row.status,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      durationMs: row.duration_ms,
      attempt: row.attempt,
      reason: row.reason,
    });
  }

  const pullRequest = finishPullRequest(plan.finish_pr_json);
  const gate = finishGate(plan.finish_gate_json);
  const finishStarted = plan.finish_started_at;

  const final =
    recorded.get("final_check") ??
    stage(
      "final_check",
      plan.final_check_status === "passed"
        ? "passed"
        : plan.final_check_status === "failed"
          ? "failed"
          : plan.final_check_status === "pending"
            ? "waiting"
            : "pending",
      null,
      null,
      now,
      plan.final_check_status === "failed" ? "final check failed" : null,
    );

  const prFinishedAt = gate?.startedAt ?? plan.finish_merged_at ?? (plan.finish_status === "waiting" ? now : null);
  const pr =
    recorded.get("pr") ??
    (finishStarted === null
      ? stage("pr", "pending", null, null, now)
      : pullRequest
        ? stage("pr", "passed", finishStarted, prFinishedAt, now)
        : plan.finish_status === "pending"
          ? stage("pr", "running", finishStarted, null, now)
          : stage(
              "pr",
              plan.finish_status === "failed" ? "failed" : "waiting",
              finishStarted,
              prFinishedAt,
              now,
              plan.finish_status === "failed" ? "pull request failed" : "waiting on the pull request",
            ));

  const gateFinishedAt = plan.finish_merged_at ?? (plan.finish_status === "waiting" ? now : null);
  const gateStage =
    recorded.get("gate") ??
    (gate === null
      ? stage("gate", "pending", null, null, now)
      : stage(
          "gate",
          gate.status === "success" || gate.status === "passed"
            ? "passed"
            : gate.status === "failure" || gate.status === "failed"
              ? "failed"
              : plan.finish_merged_at !== null
                ? "passed"
                : "waiting",
          gate.startedAt ?? finishStarted,
          gateFinishedAt,
          now,
          gate.status === "failure" || gate.status === "failed" ? "CI gate failed" : null,
        ));

  const merge =
    recorded.get("merge") ??
    (plan.finish_merged_at === null
      ? stage("merge", "pending", null, null, now)
      : stage("merge", "passed", gateFinishedAt ?? plan.finish_merged_at, plan.finish_merged_at, now));

  const branchDelete =
    recorded.get("branch_delete") ??
    (plan.finish_branch_deleted_at === null
      ? stage("branch_delete", plan.finish_merged_at === null ? "pending" : "waiting", plan.finish_merged_at, null, now)
      : stage(
          "branch_delete",
          "passed",
          plan.finish_merged_at ?? plan.finish_branch_deleted_at,
          plan.finish_branch_deleted_at,
          now,
        ));

  const done =
    recorded.get("done") ??
    (plan.completed_at === null
      ? stage("done", "pending", null, null, now)
      : stage("done", "passed", plan.finish_merged_at ?? plan.completed_at, plan.completed_at, now));

  return [final, pr, gateStage, merge, branchDelete, done];
}

function buildPlan(db: Database, plan: PlanViewRow, now: number): StatusPlan {
  const steps = getPlanSteps(db, plan.id, plan.version);
  const step = currentStep(db, plan.id, plan.version);
  const stepRows = steps.map((entry) => stepView(db, entry));
  const currentRow = step ? stepRows.find((entry) => entry.id === step.id) : undefined;
  const error = finishError(plan.finish_error_json);
  const pullRequest = finishPullRequest(plan.finish_pr_json);
  const gate = finishGate(plan.finish_gate_json);
  const finishFields = finishSummary({
    planStatus: plan.status,
    finishStatus: plan.finish_status,
    error,
    pullRequest,
    gate,
    startedAt: plan.finish_started_at,
    mergeCommit: plan.finish_merge_commit,
    mergedAt: plan.finish_merged_at,
    branchDeletedAt: plan.finish_branch_deleted_at,
    nextRetryAt: plan.finish_next_retry_at,
    currentKey: step?.key ?? null,
    currentStatus: step?.status ?? null,
    currentReason: currentRow?.blockedReason ?? null,
  });
  const additions = stepRows.reduce((total, entry) => total + entry.additions, 0);
  const deletions = stepRows.reduce((total, entry) => total + entry.deletions, 0);
  const fileCount = stepRows.reduce((total, entry) => total + entry.fileCount, 0);
  return {
    id: plan.id,
    title: plan.title,
    goal: plan.goal,
    status: plan.status,
    priority: plan.priority,
    priorityReason: plan.priority_reason,
    createdAt: plan.created_at,
    finalCheck: plan.final_check_status,
    branch: plan.branch,
    baseCommit: plan.base_commit,
    currentStep: step?.key ?? null,
    currentStatus: step?.status ?? null,
    currentStepId: step?.id ?? null,
    doneSteps: steps.filter((entry) => entry.status === "done").length,
    totalSteps: steps.length,
    finishStatus: plan.finish_status,
    finishError: finishFields.error,
    finishStartedAt: plan.finish_started_at,
    finishWaitingReason: plan.finish_waiting_reason,
    finishNextRetryAt: finishFields.nextRetryAt,
    finishPullRequest: finishFields.pullRequest,
    finishGate: finishFields.gate,
    finishDetail: finishFields.detail,
    finish: finishFields,
    mergeCommit: finishFields.mergeCommit,
    mergedAt: finishFields.mergedAt,
    branchDeletedAt: finishFields.branchDeletedAt,
    stages: finishStages(db, plan, now),
    steps: stepRows,
    additions,
    deletions,
    fileCount,
  };
}

/** One plan by id, in the same shape as the plan set. */
export function statusPlan(db: Database, planId: string, now = Date.now()): StatusPlan | null {
  const plan = checkedRow(
    planViewRowSchema,
    db.query(`SELECT ${PLAN_VIEW_FIELDS} ${PLAN_VIEW_FROM} WHERE p.id = ?`).get(planId),
  );
  return plan ? buildPlan(db, plan, now) : null;
}

/**
 * The plan set the status surfaces share: active and paused plans, plus blocked
 * plans touched in the last day. Each plan carries its ordered steps and finish.
 */
export function statusPlans(db: Database, now: number, limit = 6): StatusPlan[] {
  return checkedRows(
    planViewRowSchema,
    db
      .query(
        `SELECT ${PLAN_VIEW_FIELDS} ${PLAN_VIEW_FROM}
         WHERE p.status IN ('active','paused')
            OR (p.status = 'blocked' AND p.updated_at > ?)
         ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END,
                  p.updated_at DESC LIMIT ?`,
      )
      .all(now - 24 * 60 * 60_000, limit),
  ).map((plan) => buildPlan(db, plan, now));
}

/** Recently finished or cancelled plans, for the board's history strip. */
export function statusRecentPlans(db: Database, now: number, limit = 5): StatusPlan[] {
  return checkedRows(
    planViewRowSchema,
    db
      .query(
        `SELECT ${PLAN_VIEW_FIELDS} ${PLAN_VIEW_FROM}
         WHERE p.status IN ('done','cancelled') AND p.updated_at > ?
         ORDER BY p.updated_at DESC LIMIT ?`,
      )
      .all(now - 7 * 24 * 60 * 60_000, limit),
  ).map((plan) => buildPlan(db, plan, now));
}

/** The numbered draft queue for one workspace. Lower priority number runs first. */
export function statusDrafts(db: Database, workspaceId: string, limit = 50): StatusDraft[] {
  const rows = checkedRows(
    statusDraftsRowSchema,
    db
      .query(
        `SELECT p.id, p.title, p.goal, p.priority, p.priority_reason, p.created_at, p.branch, p.base_commit,
                p.version,
                ROW_NUMBER() OVER (ORDER BY p.priority ASC, p.created_at ASC, p.id ASC) AS queue_rank,
                (SELECT COUNT(*) FROM steps s WHERE s.plan_id = p.id AND s.plan_version = p.version) AS step_count
         FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE p.status = 'draft' AND s.workspace_id = ?
         ORDER BY p.priority ASC, p.created_at ASC, p.id ASC LIMIT ?`,
      )
      .all(workspaceId, limit),
  );
  return rows.map((row) => {
    const steps = checkedRows(
      draftStepRowSchema,
      db
        .query(
          `SELECT key, title, description, acceptance_json, depends_on_json
           FROM steps WHERE plan_id = ? AND plan_version = ? ORDER BY created_at, key`,
        )
        .all(row.id, row.version),
    );
    return {
      id: row.id,
      title: row.title,
      goal: row.goal,
      queueRank: row.queue_rank,
      priority: row.priority,
      priorityReason: row.priority_reason,
      createdAt: row.created_at,
      branch: row.branch,
      baseCommit: row.base_commit,
      stepCount: row.step_count,
      steps: steps.map((step) => {
        const acceptance = storedAcceptance(step.acceptance_json).find((criterion) => criterion.kind === "command");
        return {
          key: step.key,
          title: step.title,
          description: step.description,
          acceptance: acceptance?.command ?? null,
          dependsOn: checkedJson(textListSchema, step.depends_on_json, []),
        };
      }),
    };
  });
}
