import type { Database } from "bun:sqlite";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import type { StepRow } from "#src/capabilities/plans/domain/plan.ts";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { assertStepBound, getLatestRunForStep } from "#src/capabilities/runs/index.ts";
import { parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

/**
 * The one plan and step view the status surfaces read. The card, the status
 * command and the tool result all render this, so there is no second status
 * logic. Times and results come from the latest run; truth comes from the
 * engine's own step binding, never from a status guess.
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

export interface StatusPlan {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly finalCheck: string;
  readonly mergeCommit: string | null;
  readonly currentStep: string | null;
  readonly currentStatus: string | null;
  readonly currentStepId: string | null;
  readonly branch: string | null;
  readonly doneSteps: number;
  readonly totalSteps: number;
  readonly steps: readonly StatusStep[];
}

interface CurrentStep {
  readonly id: string;
  readonly key: string;
  readonly status: string;
}

function mergeCommits(db: Database): Map<string, string> {
  const mergeRows = rowsOf<{ plan_id: string; merge_commit: string | null }>(
    db
      .query(
        `SELECT json_extract(payload_json,'$.planId') AS plan_id,
                json_extract(payload_json,'$.mergeCommit') AS merge_commit
         FROM truth_events WHERE event = 'plan.merged'`,
      )
      .all(),
  );
  const mergeMap = new Map<string, string>();
  for (const entry of mergeRows) {
    if (entry.merge_commit) mergeMap.set(entry.plan_id, entry.merge_commit);
  }
  return mergeMap;
}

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

/**
 * The plan set the status surfaces share: active and paused plans, plus blocked
 * plans touched in the last day. Each plan carries its ordered steps.
 */
export function statusPlans(db: Database, now: number, limit = 6): StatusPlan[] {
  const mergeRows = mergeCommits(db);
  const stepCountByPlan = new Map(
    rowsOf<{ plan_id: string; done: number; total: number }>(
      db
        .query(
          `SELECT s.plan_id AS plan_id,
                  SUM(CASE WHEN s.status = 'done' THEN 1 ELSE 0 END) AS done,
                  COUNT(*) AS total
           FROM steps s JOIN plans p ON p.id = s.plan_id AND s.plan_version = p.version
           GROUP BY s.plan_id`,
        )
        .all(),
    ).map((entry) => [entry.plan_id, { done: entry.done, total: entry.total }] as const),
  );
  return rowsOf<{
    id: string;
    title: string;
    status: string;
    version: number;
    final_check_status: string;
    branch: string | null;
  }>(
    db
      .query(
        `SELECT id, title, status, version, final_check_status, branch FROM plans
         WHERE status IN ('active','paused')
            OR (status = 'blocked' AND updated_at > ?)
         ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END,
                  updated_at DESC LIMIT ?`,
      )
      .all(now - 24 * 60 * 60_000, limit),
  ).map((plan) => {
    const step = currentStep(db, plan.id, plan.version);
    const count = stepCountByPlan.get(plan.id);
    return {
      id: plan.id,
      title: plan.title,
      status: plan.status,
      finalCheck: plan.final_check_status,
      mergeCommit: mergeRows.get(plan.id) ?? null,
      currentStep: step?.key ?? null,
      currentStatus: step?.status ?? null,
      currentStepId: step?.id ?? null,
      branch: plan.branch,
      doneSteps: count?.done ?? 0,
      totalSteps: count?.total ?? 0,
      steps: getPlanSteps(db, plan.id, plan.version).map((entry) => stepView(db, entry)),
    };
  });
}
