import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { storedAcceptance } from "#src/agent/acceptance.ts";
import { type AcceptanceCriterion, runAcceptance } from "#src/agent/verify.ts";
import { withEffect } from "#src/capabilities/effects/index.ts";
import {
  CHECK_RULES,
  type CheckDiagnostic,
  type CheckState,
  type CheckVerdict,
  type ConductorCheck,
  findMissingEntry,
  formatVerdict,
  isPassingState,
  type ProjectTestRun,
  stateOfDiagnostics,
  summarizeVerdict,
} from "#src/capabilities/enforcement/index.ts";
import { resolveModel, SqliteModelHealth } from "#src/capabilities/models/index.ts";
import { STRONGER_ROLE } from "#src/capabilities/plans/application/escalation.ts";
import {
  findingsAdded,
  isOldTestFailure,
  recordLeftFindings,
} from "#src/capabilities/plans/application/evidence/old-findings.ts";
import {
  recordedCommandSpecs,
  recordedExitFailure,
  splitRecorded,
} from "#src/capabilities/plans/application/evidence/step-evidence.ts";
import { LEVEL_ORDERS, type RepairLevel, repairLevelAt } from "#src/capabilities/plans/application/repair-levels.ts";
import { finishStage, startStage } from "#src/capabilities/plans/application/stage-events.ts";
import type { PlanRow } from "#src/capabilities/plans/domain/plan.ts";
import { planRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { inCheckoutOf } from "#src/capabilities/runs/application/work/commit-checkout.ts";
import { captureEvidence } from "#src/capabilities/truth/index.ts";
import { recordCompletionVideo } from "#src/capabilities/visual/index.ts";
import { addPlanStep, audit, evaluatePlan, getWorkspace } from "#src/engine/domain.ts";
import { getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { hashString } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { resolveInside } from "#src/shared/fs.ts";
import { gitText } from "#src/shared/git.ts";
import type { Logger } from "#src/shared/logging.ts";
import { checkedRow, checkedRows, countRowSchema, idRowSchema } from "#src/shared/schema.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";

const runFinalGatesRowSchema = z.object({ at: z.number().nullable() });

const finalCheckRowSchema = z.object({ final_check_status: z.string(), final_check_kind: z.string().nullable() });

const recordFinalFailureRowSchema = z.object({ final_check_json: z.string().nullable(), status: z.string() });

const unchangedRepairCountRowSchema = z.object({ hash: z.string().nullable() });

/** The state a plan-level final check reads. */
export interface FinalGateHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  now(): number;
  readonly logger: Logger;
  readonly ownerId: string;
  /** Conductor's own check. Production always wires the real checker. */
  readonly checkTarget: ConductorCheck;
  /** The project's tests, run by Conductor itself. */
  readonly testTarget: ProjectTestRun;
  /**
   * The commits this process checked and found good. Only these are merged: a
   * status in the database can be old, or written by somebody else.
   */
  readonly provenCommits: Set<string>;
}

/**
 * Transient failures in a row before a failure is handed to the agent after
 * all. An outside problem lasts longer than a slow command, so it is waited
 * out longer; but the text of a failure can only suggest its cause (a project
 * about rate limits prints "rate limit" when its own test fails), and a check
 * that hangs because of the work times out every time. Neither may wait forever.
 */
const OUTSIDE_RETRY_LIMIT = 12;
const TIMEOUT_RETRY_LIMIT = 3;

/**
 * How a failed Conductor check is retried. A rule finding or an unprovable
 * tree is deterministic: the same tree fails the same way. A checker that
 * could not run gets one retry, then blocks instead of looping.
 */
export function classifyCheckFailure(state: CheckState, attempt: number): "transient" | "deterministic" {
  switch (state) {
    case "error":
      return attempt < 2 ? "transient" : "deterministic";
    case "compliant":
    case "noncompliant":
    case "unverified":
      return "deterministic";
  }
}

/** The verdict as stored in audit rows: everything a later reader needs to re-judge it. */
function verdictRecord(verdict: CheckVerdict): Record<string, unknown> {
  return {
    state: verdict.state,
    treeHash: verdict.treeHash,
    checkerVersion: verdict.checkerVersion,
    durationMs: verdict.durationMs,
    diagnostics: verdict.diagnostics,
  };
}

/**
 * Failures outside the work: the network, DNS, a registry or provider that is
 * down or rate-limited, a full disk. The agent cannot fix these, so they are
 * waited out, never handed to it and never counted against the plan.
 */
const EXTERNAL_FAILURE =
  /(enotfound|eai_again|getaddrinfo|could not resolve host|network is unreachable|etimedout|socket hang up|rate limit|too many requests|service unavailable|bad gateway|gateway timeout|no space left on device|enospc)/;

/**
 * A wall clock, a killed child or an infrastructure exit is transient. A failed
 * acceptance with a stable output is deterministic. The classifier is the only
 * place that decides, so the tick and the repair command agree.
 */
export function classifyFinalGateFailure(summary: string, output: string): "transient" | "deterministic" {
  const text = `${summary}\n${output}`.toLowerCase();
  if (
    /(timed out|timeout|exceeded|killed|sigterm|sigkill|infrastructure|no assertion|econnreset|econnrefused)/.test(
      text,
    ) ||
    EXTERNAL_FAILURE.test(text)
  ) {
    return "transient";
  }
  return "deterministic";
}

function finalGateHead(plan: PlanRow, root: string): string | null {
  return plan.branch ? gitText(root, ["rev-parse", "--verify", plan.branch]) : null;
}

function backoffMs(attempts: number): number {
  return Math.min(8 * 60_000, 15_000 * 2 ** attempts) * (0.5 + Math.random() * 0.5);
}

export async function runFinalGates(host: FinalGateHost): Promise<number> {
  const now = host.now();
  const plans = checkedRows(
    planRowSchema,
    host.db
      .query(
        `SELECT * FROM plans
         WHERE status = 'active'
           AND final_check_status IN ('none','pending')
           AND (final_check_next_retry_at IS NULL OR final_check_next_retry_at <= ?)`,
      )
      .all(now),
  );
  let ran = 0;
  for (const plan of plans) {
    const steps = getPlanSteps(host.db, plan.id);
    const isSettled = steps.every((s) => s.status === "done" || s.status === "cancelled");
    if (!isSettled) continue;
    const session = getSession(host.db, plan.session_id);
    const workspace = session ? getWorkspace(host.db, session.workspace_id) : null;
    if (!workspace) continue;
    const head = finalGateHead(plan, workspace.root_path);
    // The plan's own criteria only add to the Conductor check; none replaces it.
    const criteria = storedAcceptance(plan.final_check_json);
    const { rest } = splitRecorded(criteria);
    const attemptsRow = checkedRow(
      countRowSchema,
      host.db.query("SELECT final_check_attempts AS n FROM plans WHERE id = ?").get(plan.id),
    );
    const attempts = (attemptsRow?.n ?? 0) + 1;

    const stageId = startStage({
      db: host.db,
      planId: plan.id,
      stage: "final_check",
      now,
      attempt: attempts,
      dedupeKey: `final:${plan.id}:${head ?? "no-head"}:${attempts}`,
      detail: { head, attempts },
    });
    const effectRun = await withEffect(
      { db: host.db, owner: host.ownerId, now: () => host.now() },
      {
        kind: "final-gate",
        entityId: plan.id,
        idempotencyKey: `final:${plan.id}:${plan.version}:${head ?? "no-head"}:${attempts}`,
        ttlMs: 10 * 60_000,
        heartbeatMs: 30_000,
        maxAttempts: 1,
        classify: (error) => classifyFinalGateFailure(String(error), ""),
      },
      async (context) => {
        // The plan branch's exact commit is judged, never whatever the main folder has checked out.
        const ref = plan.branch ? (head ?? plan.branch) : null;
        const planBase = { root: workspace.root_path, base: plan.base_commit };
        const codeVerdict = newFindingsOnly(host, planBase, host.checkTarget(workspace.root_path, { ref }));
        const commit = ref ?? "HEAD";
        const testFailure = isPassingState(codeVerdict.state)
          ? (findMissingEntry(workspace.root_path, commit, plan.base_commit) ??
            (await newTestFailure(host, planBase, commit)))
          : null;
        const verdict = testFailure
          ? { ...codeVerdict, state: stateOfDiagnostics([testFailure]), diagnostics: [testFailure] }
          : codeVerdict;
        if (!isPassingState(verdict.state)) {
          const summary = summarizeVerdict(verdict);
          const output = formatVerdict(verdict);
          const hasInstallProblem = verdict.diagnostics.some(
            (entry) => entry.ruleId === CHECK_RULES.packagesMissing.id,
          );
          const kind = hasInstallProblem
            ? classifyFinalGateFailure(summary, output)
            : classifyCheckFailure(verdict.state, attempts);
          recordFinalFailure(host, context, {
            planId: plan.id,
            kind,
            attempts,
            head,
            summary,
            output,
            check: verdictRecord(verdict),
          });
          return { hasPassed: false };
        }
        // The plan's own criteria run on the finished work, never on whatever the owner's folder holds.
        const inWork = <T>(work: (path: string) => Promise<T>): Promise<T> =>
          ref && criteria.length > 0 ? inCheckoutOf(workspace.root_path, ref, work) : work(workspace.root_path);
        const { acceptance, recordedFailure } = await inWork(async (cwd) => ({
          recordedFailure: await runRecorded(now, {
            planId: plan.id,
            root: workspace.root_path,
            cwd,
            criteria,
          }),
          acceptance: await runAcceptance(rest, {
            workspaceRoot: cwd,
            db: host.db,
            maxOutputBytes: host.config.tuning.verifyOutputBytes,
          }),
        }));
        const hasPassed = acceptance.hasPassed && recordedFailure === null;
        const summary = recordedFailure ?? acceptance.failureSummary;
        if (hasPassed) {
          if (head) host.provenCommits.add(head);
          await recordPlanVideo(host, plan.id, workspace.root_path, attempts, context.token);
          tx(host.db, () => {
            if (!context.isCurrent()) return;
            host.db
              .query(
                `UPDATE plans SET final_check_status = 'passed', final_check_kind = NULL,
                   final_check_attempts = 0, final_check_next_retry_at = NULL, final_check_head = ?,
                   final_check_output_hash = NULL, updated_at = ? WHERE id = ?`,
              )
              .run(head, now, plan.id);
            evaluatePlan(host.db, plan.id, now);
            audit(host.db, now, "system", "plan.final_check_passed", "plan", plan.id, undefined, {
              effectToken: context.token,
              attempt: attempts,
              check: verdictRecord(verdict),
            });
          });
          return { hasPassed: true };
        }
        recordFinalFailure(host, context, {
          planId: plan.id,
          kind: classifyFinalGateFailure(summary, acceptance.outputTail),
          attempts,
          head,
          summary,
          output: acceptance.outputTail,
          check: verdictRecord(verdict),
        });
        return { hasPassed: false };
      },
    );
    if (effectRun.status === "done") ran++;
    if (effectRun.status === "failed") {
      // The check itself crashed. Without a retry time the next tick would run
      // it again at once, every second, with nothing to show for it.
      const nextRetryAt = Math.round(now + backoffMs(attempts));
      host.db
        .query("UPDATE plans SET final_check_attempts = ?, final_check_next_retry_at = ?, updated_at = ? WHERE id = ?")
        .run(attempts, nextRetryAt, now, plan.id);
      host.logger.error("final gate crashed", { planId: plan.id, error: effectRun.reason, nextRetryAt });
    }
    if (effectRun.status === "busy") {
      const lastWaitingAudit = checkedRow(
        runFinalGatesRowSchema,
        host.db
          .query("SELECT MAX(at) AS at FROM audit_log WHERE action = ? AND entity_id = ?")
          .get("plan.final_check_waiting", plan.id),
      );
      if (typeof lastWaitingAudit?.at !== "number" || now - lastWaitingAudit.at >= 60_000) {
        audit(host.db, now, "system", "plan.final_check_waiting", "plan", plan.id, undefined, {
          reason: "waiting_for_capacity",
          gate: "final-gate",
        });
      }
    }
    const finalRow = checkedRow(
      finalCheckRowSchema,
      host.db.query("SELECT final_check_status, final_check_kind FROM plans WHERE id = ?").get(plan.id),
    );
    if (effectRun.status === "busy") {
      finishStage({
        db: host.db,
        id: stageId,
        status: "waiting",
        now,
        reason: "waiting for final-gate capacity",
      });
    } else if (finalRow?.final_check_status === "passed") {
      finishStage({ db: host.db, id: stageId, status: "passed", now, detail: { head, attempts } });
    } else if (finalRow?.final_check_status === "failed") {
      finishStage({
        db: host.db,
        id: stageId,
        status: "failed",
        now,
        reason: finalRow.final_check_kind ?? "final check failed",
        detail: { head, attempts },
      });
    } else {
      finishStage({
        db: host.db,
        id: stageId,
        status: "waiting",
        now,
        reason: finalRow?.final_check_kind ?? "retry scheduled",
        detail: { head, attempts },
      });
    }
    host.logger.info("final gate ran", {
      planId: plan.id,
      hasPassed: effectRun.status === "done" && effectRun.outcome?.hasPassed === true,
    });
  }
  return ran;
}

/** Runs the commands whose run is recorded as proof, and says what failed, or null. */
async function runRecorded(
  now: number,
  plan: {
    readonly planId: string;
    readonly root: string;
    readonly cwd: string;
    readonly criteria: readonly AcceptanceCriterion[];
  },
): Promise<string | null> {
  const { recordedCriteria } = splitRecorded(plan.criteria);
  if (recordedCriteria.length === 0) {
    const tapePath = terminalDemoClaim(plan.criteria);
    return tapePath ? `terminal demo claims a cast that is missing: ${tapePath}` : null;
  }
  const evidence = await captureEvidence({
    // Conductor's own record, kept where the agent cannot rewrite it.
    outputRoot: join(workspaceStateDir(plan.root), "evidence", "plans"),
    stepId: plan.planId,
    runId: "final",
    cwd: plan.cwd,
    now,
    commands: recordedCommandSpecs(recordedCriteria, plan.cwd),
  });
  return recordedExitFailure(
    recordedCriteria,
    evidence.manifest.commands.map((command) => command.exitCode),
  );
}

interface PlanBase {
  readonly root: string;
  readonly base: string | null;
}

/**
 * The verdict without what the project already had when the plan started. A
 * project with no code yet has nothing old: an empty base excuses nothing.
 */
function newFindingsOnly(host: FinalGateHost, { root, base }: PlanBase, verdict: CheckVerdict): CheckVerdict {
  if (isPassingState(verdict.state) || verdict.state === "error" || base === null) return verdict;
  if (verdict.diagnostics.some((entry) => entry.ruleId === CHECK_RULES.noSourceFiles.id)) return verdict;
  const added = findingsAdded(host.checkTarget, { root, base }, verdict);
  if (added.kind === "unknown") return verdict;
  const oldCount = verdict.diagnostics.length - added.diagnostics.length;
  if (added.diagnostics.length === 0) {
    recordLeftFindings(host.db, host.now(), root, {
      tree: verdict.treeHash,
      checker: verdict.checkerVersion,
      count: oldCount,
    });
  }
  return { ...verdict, state: stateOfDiagnostics(added.diagnostics), diagnostics: added.diagnostics };
}

/** The failure of the plan's tests, or null when they pass or only fail where they failed before the plan. */
async function newTestFailure(
  host: FinalGateHost,
  { root, base }: PlanBase,
  ref: string,
): Promise<CheckDiagnostic | null> {
  const failure = await host.testTarget(root, ref);
  if (!failure || base === null) return failure;
  return isOldTestFailure(failure, await host.testTarget(root, base)) ? null : failure;
}

export interface FinalFailure {
  readonly planId: string;
  readonly kind: "transient" | "deterministic";
  readonly attempts: number;
  readonly head: string | null;
  readonly summary: string;
  readonly output: string;
  readonly check: Record<string, unknown>;
}

const FINAL_REPAIR_PREFIX = "final-repair-";
const REPAIR_OUTPUT_CHARS = 6000;

/**
 * An external failure (the network, a provider, the disk) is not the agent's to
 * fix: the gate waits and retries with capped backoff and never fails the plan.
 * A failure in the work always goes back to the agent, with no round limit:
 * Conductor adds a repair step carrying the exact failure, whose acceptance is
 * the plan's own final criteria, and the gate runs again once it is done. When
 * the same failure returns unchanged, the next repair climbs REPAIR_LEVEL_ORDER.
 * Nobody is asked. The Conductor check and the plan's own criteria record
 * failures the same way.
 */
function recordFinalFailure(
  host: FinalGateHost,
  context: { readonly token: number; isCurrent(): boolean },
  failure: FinalFailure,
): void {
  const now = host.now();
  const outputHash = hashString(failure.output);
  const retryLimit = EXTERNAL_FAILURE.test(`${failure.summary}\n${failure.output}`.toLowerCase())
    ? OUTSIDE_RETRY_LIMIT
    : TIMEOUT_RETRY_LIMIT;
  if (failure.kind === "transient" && transientStreak(host.db, failure.planId) < retryLimit) {
    const nextRetryAt = now + backoffMs(failure.attempts);
    tx(host.db, () => {
      if (!context.isCurrent()) return;
      host.db
        .query(
          `UPDATE plans SET final_check_status = 'pending', final_check_kind = 'transient',
             final_check_attempts = ?, final_check_next_retry_at = ?, final_check_head = ?,
             final_check_output_hash = ?, updated_at = ? WHERE id = ?`,
        )
        .run(failure.attempts, nextRetryAt, failure.head, outputHash, now, failure.planId);
      audit(host.db, now, "system", "plan.final_check_retried", "plan", failure.planId, undefined, {
        summary: failure.summary,
        output: failure.output,
        nextRetryAt,
        attempts: failure.attempts,
        effectToken: context.token,
        check: failure.check,
      });
    });
    return;
  }
  addRepairStep(host, context, failure, {
    title: "Make the final check pass",
    opening: "Every step passed, but the plan's final check failed on the merged work.",
  });
}

/** What the agent is told a repair is about, before the failure itself. */
export interface RepairOccasion {
  readonly title: string;
  readonly opening: string;
}

/** The parts of a host a repair step is written with. */
export type RepairHost = Pick<FinalGateHost, "db" | "config" | "now">;

/**
 * Sends a failure back to the agent as the plan's next step. The plan is judged
 * again once that step is done.
 */
export function addRepairStep(
  host: RepairHost,
  context: { readonly token: number; isCurrent(): boolean },
  failure: FinalFailure,
  occasion: RepairOccasion,
): void {
  const now = host.now();
  const outputHash = hashString(failure.output);
  tx(host.db, () => {
    if (!context.isCurrent()) return;
    const plan = checkedRow(
      recordFinalFailureRowSchema,
      host.db.query("SELECT final_check_json, status FROM plans WHERE id = ?").get(failure.planId),
    );
    if (plan?.status !== "active") return;
    const criteria = storedAcceptance(plan.final_check_json);
    const repairNumber = finalRepairCount(host.db, failure.planId) + 1;
    const stuckCount = unchangedRepairCount(host.db, failure.planId, outputHash);
    const level = repairLevelAt(stuckCount);
    const model =
      level === "stronger_model"
        ? resolveModel({ roles: host.config.models.roles }, STRONGER_ROLE, new SqliteModelHealth(host.db), now).model
        : null;
    const step = addPlanStep(host.db, {
      planId: failure.planId,
      key: `${FINAL_REPAIR_PREFIX}${repairNumber}`,
      title: occasion.title,
      description: repairBrief(failure, criteria, level, stuckCount, occasion.opening),
      acceptance: criteria,
      model,
      now,
    });
    host.db
      .query(
        `UPDATE plans SET final_check_status = 'pending', final_check_kind = 'deterministic',
           final_check_attempts = ?, final_check_next_retry_at = NULL, final_check_head = ?,
           final_check_output_hash = ?, updated_at = ? WHERE id = ?`,
      )
      .run(failure.attempts, failure.head, outputHash, now, failure.planId);
    audit(host.db, now, "system", "plan.final_check_repair_requested", "plan", failure.planId, undefined, {
      summary: failure.summary,
      output: failure.output,
      outputHash,
      effectToken: context.token,
      attempt: failure.attempts,
      repairNumber,
      level,
      model,
      stepId: step.id,
      check: failure.check,
    });
  });
}

/** How many times in a row the final check was only waited out, since it last went to the agent. */
function transientStreak(db: Database, planId: string): number {
  return (
    checkedRow(
      countRowSchema,
      db
        .query(
          `SELECT COUNT(*) AS n FROM audit_log WHERE action = 'plan.final_check_retried' AND entity_type = 'plan' AND entity_id = ?1
             AND id > COALESCE((SELECT MAX(id) FROM audit_log
                                WHERE action = 'plan.final_check_repair_requested' AND entity_type = 'plan' AND entity_id = ?1), '')`,
        )
        .get(planId),
    )?.n ?? 0
  );
}

/** Repair steps Conductor already added for this plan's final check. */
function finalRepairCount(db: Database, planId: string): number {
  return (
    checkedRow(
      countRowSchema,
      db
        .query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ? AND key LIKE ?")
        .get(planId, `${FINAL_REPAIR_PREFIX}%`),
    )?.n ?? 0
  );
}

/** How many repairs in a row ended on this exact failure: no progress. */
export function unchangedRepairCount(db: Database, planId: string, outputHash: string): number {
  const hashes = checkedRows(
    unchangedRepairCountRowSchema,
    db
      .query(
        `SELECT json_extract(after_json, '$.outputHash') AS hash FROM audit_log
         WHERE action = 'plan.final_check_repair_requested' AND entity_id = ? ORDER BY id DESC`,
      )
      .all(planId),
  );
  let count = 0;
  for (const { hash } of hashes) {
    if (hash !== outputHash) break;
    count += 1;
  }
  return count;
}

/** The exact failure, as the agent's next task, with the level's orders. */
function repairBrief(
  failure: FinalFailure,
  criteria: readonly AcceptanceCriterion[],
  level: RepairLevel,
  stuckCount: number,
  opening: string,
): string {
  const output =
    failure.output.length > REPAIR_OUTPUT_CHARS ? failure.output.slice(-REPAIR_OUTPUT_CHARS) : failure.output;
  return [
    opening,
    ...LEVEL_ORDERS[level],
    "Never weaken, skip or delete a check or a test to make it pass; fix the work.",
    ...(stuckCount > 0 ? [`The same failure has now come back ${stuckCount} time(s) unchanged.`] : []),
    "",
    "The final check is Conductor's own check of the whole plan branch, plus these criteria:",
    ...(criteria.length > 0 ? criteria.map((criterion) => `- ${JSON.stringify(criterion)}`) : ["- (none)"]),
    "",
    `Failure: ${failure.summary}`,
    "",
    "Output:",
    output,
  ].join("\n");
}

/**
 * The completion clip is built from the image artifacts the steps actually
 * produced. With fewer than two frames there is no clip, and the plan still
 * closes on its manual proof; the audit records which path was taken.
 */
async function recordPlanVideo(
  host: FinalGateHost,
  planId: string,
  root: string,
  attempt: number,
  effectToken: number,
): Promise<void> {
  const existingVideo = checkedRow(
    idRowSchema,
    host.db
      .query(
        "SELECT id FROM audit_log WHERE action IN ('plan.video_skipped','plan.video_recorded') AND entity_id = ? AND json_extract(after_json, '$.attempt') = ? LIMIT 1",
      )
      .get(planId, attempt),
  );
  if (existingVideo) return;
  const frames: string[] = [];
  const seen = new Set<string>();
  for (const step of getPlanSteps(host.db, planId)) {
    for (const criterion of storedAcceptance(step.acceptance_json)) {
      if (criterion.kind !== "artifact" || !/\.png$/i.test(criterion.path)) continue;
      const path = resolveInside(root, criterion.path);
      if (!existsSync(path) || seen.has(path)) continue;
      seen.add(path);
      frames.push(path);
    }
  }
  if (frames.length < 2) {
    audit(host.db, host.now(), "system", "plan.video_skipped", "plan", planId, undefined, {
      reason: "fewer than two image artifacts",
      attempt,
      effectToken,
    });
    return;
  }
  try {
    const fps = Math.max(0.1, Math.min(2, frames.length / 20));
    const video = await recordCompletionVideo({
      frames,
      outputPath: join(workspaceStateDir(root), "videos", `${planId}.mp4`),
      fps,
      minSeconds: 15,
      maxSeconds: 45,
    });
    audit(host.db, host.now(), "system", "plan.video_recorded", "plan", planId, undefined, {
      path: video.path,
      bytes: video.bytes,
      durationMs: video.durationMs,
      attempt,
      effectToken,
    });
  } catch (error) {
    audit(host.db, host.now(), "system", "plan.video_skipped", "plan", planId, undefined, {
      reason: String(error),
    });
  }
}

/** A .tape file or a vhs command is a terminal demo claim that needs a cast. */
function terminalDemoClaim(criteria: readonly AcceptanceCriterion[]): string | null {
  for (const criterion of criteria) {
    if ((criterion.kind === "file" || criterion.kind === "artifact") && criterion.path.endsWith(".tape")) {
      return criterion.path;
    }
    if (criterion.kind === "command" && /\bvhs\b/.test(criterion.command)) return criterion.command;
  }
  return null;
}
