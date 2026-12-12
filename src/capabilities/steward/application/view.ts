import type { Database } from "bun:sqlite";
import { z } from "zod";
import { keptStepKeyList } from "#src/capabilities/plans/index.ts";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

export interface StewardWorkspace {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
}

export interface StewardFinish {
  readonly finishStatus: string;
  readonly errorJson: string | null;
  readonly startedAt: number | null;
  readonly waitingReason: string | null;
  readonly nextRetryAt: number | null;
  readonly pullRequestJson: string | null;
  readonly gateJson: string | null;
  readonly mergeCommit: string | null;
  readonly mergedAt: number | null;
  readonly branchDeletedAt: number | null;
}

export interface StewardStep {
  readonly id: string;
  readonly key: string;
  readonly status: string;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly updatedAt: number;
}

export interface StewardPlan {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly createdAt: number;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  readonly finalCheckStatus: string;
  readonly finish: StewardFinish | null;
  readonly hasMergeEvent: boolean;
  readonly steps: readonly StewardStep[];
}

export interface StewardLease {
  readonly id: string;
  readonly sessionId: string;
  readonly ownerId: string;
  readonly acquiredAt: number;
  readonly heartbeatAt: number;
  readonly expiresAt: number;
}

export interface StewardRun {
  readonly id: string;
  readonly stepId: string;
  readonly sessionId: string;
  readonly status: string;
  readonly attempt: number;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly updatedAt: number;
}

export interface StewardState {
  readonly workspaceId: string;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: number | null;
  readonly fencingToken: number;
  readonly paused: boolean;
  readonly consecutiveFailures: number;
  readonly lastDecisionAt: number | null;
  readonly lastPlanId: string | null;
  readonly lastProgressAt: number | null;
  readonly lastProgressPlanId: string | null;
  readonly updatedAt: number;
}

export interface StewardDecision {
  readonly id: string;
  readonly workspaceId: string;
  readonly observedPlanId: string | null;
  readonly observedStatus: string | null;
  readonly observedFinish: string | null;
  readonly chosenPlanId: string | null;
  readonly action: string;
  readonly reason: string | null;
  readonly fencingToken: number;
  readonly idempotencyKey: string;
  readonly createdAt: number;
}

export interface StewardDeferral {
  readonly planId: string;
  readonly workspaceId: string;
  readonly deferredBy: string;
  readonly reason: string;
  readonly deferredAt: number;
}

export interface StewardView {
  readonly workspace: StewardWorkspace;
  readonly plans: readonly StewardPlan[];
  readonly leases: readonly StewardLease[];
  readonly runs: readonly StewardRun[];
  readonly stewardState: StewardState | null;
  readonly lastDecision: StewardDecision | null;
  readonly deferrals: readonly StewardDeferral[];
  readonly now: number;
}

const workspaceRowSchema = z.object({ id: z.string(), name: z.string(), root_path: z.string() });

type WorkspaceRow = z.infer<typeof workspaceRowSchema>;

const planRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  created_at: z.number(),
  branch: z.string().nullable(),
  base_commit: z.string().nullable(),
  final_check_status: z.string(),
  version: z.number(),
  version_json: z.string().nullable(),
  finish_plan_id: z.string().nullable(),
  finish_status: z.string().nullable(),
  finish_error_json: z.string().nullable(),
  finish_started_at: z.number().nullable(),
  finish_waiting_reason: z.string().nullable(),
  finish_next_retry_at: z.number().nullable(),
  finish_pr_json: z.string().nullable(),
  finish_gate_json: z.string().nullable(),
  finish_merge_commit: z.string().nullable(),
  finish_merged_at: z.number().nullable(),
  finish_branch_deleted_at: z.number().nullable(),
  has_merge_event: z.number(),
});

type PlanRow = z.infer<typeof planRowSchema>;

const stepRowSchema = z.object({
  plan_id: z.string(),
  plan_version: z.number(),
  id: z.string(),
  key: z.string(),
  status: z.string(),
  attempt_count: z.number(),
  max_attempts: z.number(),
  updated_at: z.number(),
});

type StepRow = z.infer<typeof stepRowSchema>;

const leaseRowSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  owner_id: z.string(),
  acquired_at: z.number(),
  heartbeat_at: z.number(),
  expires_at: z.number(),
});

type LeaseRow = z.infer<typeof leaseRowSchema>;

const runRowSchema = z.object({
  id: z.string(),
  step_id: z.string(),
  session_id: z.string(),
  status: z.string(),
  attempt: z.number(),
  started_at: z.number().nullable(),
  ended_at: z.number().nullable(),
  updated_at: z.number(),
});

type RunRow = z.infer<typeof runRowSchema>;

const stateRowSchema = z.object({
  workspace_id: z.string(),
  lease_owner: z.string().nullable(),
  lease_expires_at: z.number().nullable(),
  fencing_token: z.number(),
  paused: z.number(),
  consecutive_failures: z.number(),
  last_decision_at: z.number().nullable(),
  last_plan_id: z.string().nullable(),
  last_progress_at: z.number().nullable(),
  last_progress_plan_id: z.string().nullable(),
  updated_at: z.number(),
});

type StateRow = z.infer<typeof stateRowSchema>;

const decisionRowSchema = z.object({
  id: z.string(),
  workspace_id: z.string(),
  observed_plan_id: z.string().nullable(),
  observed_status: z.string().nullable(),
  observed_finish: z.string().nullable(),
  chosen_plan_id: z.string().nullable(),
  action: z.string(),
  reason: z.string().nullable(),
  fencing_token: z.number(),
  idempotency_key: z.string(),
  created_at: z.number(),
});

type DecisionRow = z.infer<typeof decisionRowSchema>;

const deferralRowSchema = z.object({
  plan_id: z.string(),
  workspace_id: z.string(),
  deferred_by: z.string(),
  reason: z.string(),
  deferred_at: z.number(),
});

type DeferralRow = z.infer<typeof deferralRowSchema>;

function hasTable(db: Database, name: string): boolean {
  return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

function stepOf(stepRow: StepRow): StewardStep {
  return {
    id: stepRow.id,
    key: stepRow.key,
    status: stepRow.status,
    attemptCount: stepRow.attempt_count,
    maxAttempts: stepRow.max_attempts,
    updatedAt: stepRow.updated_at,
  };
}

function finishOf(planRow: PlanRow): StewardFinish | null {
  if (planRow.finish_plan_id === null) return null;
  return {
    finishStatus: planRow.finish_status ?? "none",
    errorJson: planRow.finish_error_json,
    startedAt: planRow.finish_started_at,
    waitingReason: planRow.finish_waiting_reason,
    nextRetryAt: planRow.finish_next_retry_at,
    pullRequestJson: planRow.finish_pr_json,
    gateJson: planRow.finish_gate_json,
    mergeCommit: planRow.finish_merge_commit,
    mergedAt: planRow.finish_merged_at,
    branchDeletedAt: planRow.finish_branch_deleted_at,
  };
}

/**
 * The one immutable snapshot the Steward loop reads. Every plan, step, finish,
 * lease, run, decision and deferral is scoped to the workspace, and nothing is
 * written. The state tables arrive with the next migration; before that the
 * snapshot reports no state rather than failing a tick.
 */
export function stewardView(db: Database, workspaceId: string, now: number): StewardView | null {
  const workspace = checkedRow(
    workspaceRowSchema,
    db.query("SELECT id, name, root_path FROM workspaces WHERE id = ?").get(workspaceId),
  );
  if (!workspace) return null;

  const planRows = checkedRows(
    planRowSchema,
    db
      .query(
        `SELECT p.id, p.title, p.status, p.created_at, p.branch, p.base_commit,
                p.final_check_status, p.version,
                (SELECT pv.diff_json FROM plan_versions pv WHERE pv.plan_id = p.id AND pv.version = p.version) AS version_json,
                f.plan_id AS finish_plan_id, f.finish_status, f.finish_error_json,
                f.finish_started_at, f.finish_waiting_reason, f.finish_next_retry_at,
                f.finish_pr_json, f.finish_gate_json, f.finish_merge_commit,
                f.finish_merged_at, f.finish_branch_deleted_at,
                EXISTS(SELECT 1 FROM truth_events e
                       WHERE e.event = 'plan.merged'
                         AND json_extract(e.payload_json, '$.planId') = p.id) AS has_merge_event
         FROM plans p
         JOIN sessions s ON s.id = p.session_id
         LEFT JOIN plan_finish f ON f.plan_id = p.id
         WHERE s.workspace_id = ?
         ORDER BY p.created_at ASC, p.id ASC`,
      )
      .all(workspaceId),
  );

  const stepRows = checkedRows(
    stepRowSchema,
    db
      .query(
        `SELECT s.plan_id, s.plan_version, s.id, s.key, s.status, s.attempt_count, s.max_attempts, s.updated_at
         FROM steps s
         JOIN plans p ON p.id = s.plan_id
         JOIN sessions se ON se.id = p.session_id
         WHERE se.workspace_id = ?
         ORDER BY s.plan_id ASC, s.created_at ASC, s.key ASC`,
      )
      .all(workspaceId),
  );
  const stepRowsByPlan = new Map<string, StepRow[]>();
  for (const step of stepRows) {
    const planStepList = stepRowsByPlan.get(step.plan_id) ?? [];
    planStepList.push(step);
    stepRowsByPlan.set(step.plan_id, planStepList);
  }
  const stepsByPlan = new Map<string, StewardStep[]>();
  for (const planRow of planRows) {
    const planStepList = stepRowsByPlan.get(planRow.id) ?? [];
    const currentSteps = planStepList.filter((step) => step.plan_version === planRow.version);
    const currentKeys = new Set(currentSteps.map((step) => step.key));
    // A kept step is proved history carried by the version diff. It stays in the
    // plan's display list, but a key already present in the current version wins
    // so the same key is never shown twice.
    const keptSteps = keptStepKeyList(planRow.version_json)
      .filter((key) => !currentKeys.has(key))
      .sort()
      .map((key) => planStepList.filter((step) => step.key === key).sort((a, b) => b.plan_version - a.plan_version)[0])
      .filter((step) => step !== undefined);
    stepsByPlan.set(
      planRow.id,
      [...keptSteps, ...currentSteps].map((step) => stepOf(step)),
    );
  }

  const plans: StewardPlan[] = planRows.map((row) => ({
    id: row.id,
    title: row.title,
    status: row.status,
    createdAt: row.created_at,
    branch: row.branch,
    baseCommit: row.base_commit,
    finalCheckStatus: row.final_check_status,
    finish: finishOf(row),
    hasMergeEvent: row.has_merge_event === 1,
    steps: stepsByPlan.get(row.id) ?? [],
  }));

  const leases = checkedRows(
    leaseRowSchema,
    db
      .query(
        `SELECT l.id, l.session_id, l.owner_id, l.acquired_at, l.heartbeat_at, l.expires_at
         FROM leases l
         JOIN sessions s ON s.id = l.session_id
         WHERE s.workspace_id = ? AND l.released_at IS NULL AND l.expires_at > ?
         ORDER BY l.created_at ASC, l.id ASC`,
      )
      .all(workspaceId, now),
  ).map((row) => ({
    id: row.id,
    sessionId: row.session_id,
    ownerId: row.owner_id,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  }));

  const runs = checkedRows(
    runRowSchema,
    db
      .query(
        `SELECT r.id, r.step_id, r.session_id, r.status, r.attempt, r.started_at, r.ended_at, r.updated_at
         FROM runs r
         JOIN sessions s ON s.id = r.session_id
         WHERE s.workspace_id = ? AND r.status IN ('queued','running')
         ORDER BY r.created_at ASC, r.id ASC`,
      )
      .all(workspaceId),
  ).map((row) => ({
    id: row.id,
    stepId: row.step_id,
    sessionId: row.session_id,
    status: row.status,
    attempt: row.attempt,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    updatedAt: row.updated_at,
  }));

  let stewardState: StewardState | null = null;
  let lastDecision: StewardDecision | null = null;
  let deferralRecords: StewardDeferral[] = [];

  if (hasTable(db, "steward_state")) {
    const state = checkedRow(
      stateRowSchema,
      db
        .query(
          `SELECT workspace_id, lease_owner, lease_expires_at, fencing_token, paused,
                  consecutive_failures, last_decision_at, last_plan_id, last_progress_at,
                  last_progress_plan_id, updated_at
           FROM steward_state WHERE workspace_id = ?`,
        )
        .get(workspaceId),
    );
    if (state) {
      stewardState = {
        workspaceId: state.workspace_id,
        leaseOwner: state.lease_owner,
        leaseExpiresAt: state.lease_expires_at,
        fencingToken: state.fencing_token,
        paused: state.paused === 1,
        consecutiveFailures: state.consecutive_failures,
        lastDecisionAt: state.last_decision_at,
        lastPlanId: state.last_plan_id,
        lastProgressAt: state.last_progress_at,
        lastProgressPlanId: state.last_progress_plan_id,
        updatedAt: state.updated_at,
      };
    }
  }

  if (hasTable(db, "steward_decisions")) {
    const decision = checkedRow(
      decisionRowSchema,
      db
        .query(
          `SELECT id, workspace_id, observed_plan_id, observed_status,
                  observed_finish, chosen_plan_id, action, reason, fencing_token,
                  idempotency_key, created_at
           FROM steward_decisions
           WHERE workspace_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(workspaceId),
    );
    if (decision) {
      lastDecision = {
        id: decision.id,
        workspaceId: decision.workspace_id,
        observedPlanId: decision.observed_plan_id,
        observedStatus: decision.observed_status,
        observedFinish: decision.observed_finish,
        chosenPlanId: decision.chosen_plan_id,
        action: decision.action,
        reason: decision.reason,
        fencingToken: decision.fencing_token,
        idempotencyKey: decision.idempotency_key,
        createdAt: decision.created_at,
      };
    }
  }

  if (hasTable(db, "steward_deferrals")) {
    deferralRecords = checkedRows(
      deferralRowSchema,
      db
        .query(
          `SELECT plan_id, workspace_id, deferred_by, reason, deferred_at
           FROM steward_deferrals
           WHERE workspace_id = ?
           ORDER BY deferred_at ASC, plan_id ASC`,
        )
        .all(workspaceId),
    ).map((row) => ({
      planId: row.plan_id,
      workspaceId: row.workspace_id,
      deferredBy: row.deferred_by,
      reason: row.reason,
      deferredAt: row.deferred_at,
    }));
  }

  return {
    workspace: { id: workspace.id, name: workspace.name, rootPath: workspace.root_path },
    plans,
    leases,
    runs,
    stewardState,
    lastDecision,
    deferrals: deferralRecords,
    now,
  };
}
