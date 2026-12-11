import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AcceptanceCriterion, runAcceptance } from "#src/agent/verify.ts";
import { withEffect } from "#src/capabilities/effects/index.ts";
import {
  type CheckState,
  type CheckVerdict,
  type ConductorCheck,
  formatVerdict,
  isPassingState,
  summarizeVerdict,
} from "#src/capabilities/enforcement/index.ts";
import {
  recordedCommandSpecs,
  recordedExitFailure,
  splitRecorded,
} from "#src/capabilities/plans/application/evidence/step-evidence.ts";
import { finishStage, startStage } from "#src/capabilities/plans/application/stage-events.ts";
import type { PlanRow } from "#src/capabilities/plans/domain/plan.ts";
import { captureEvidence } from "#src/capabilities/truth/index.ts";
import { recordCompletionVideo } from "#src/capabilities/visual/index.ts";
import { addPlanStep, audit, evaluatePlan, getWorkspace } from "#src/engine/domain.ts";
import { getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { hashString, parseJson, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { resolveInside } from "#src/shared/fs.ts";
import type { Logger } from "#src/shared/logging.ts";
import { workspaceStateDir } from "#src/shared/state-dir.ts";

/** The state a plan-level final check reads. */
export interface FinalGateHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly logger: Logger;
  readonly ownerId: string;
  /** Conductor's own check. Production always wires the real checker. */
  readonly checkTarget: ConductorCheck;
}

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
 * A wall clock, a killed child or an infrastructure exit is transient. A failed
 * acceptance with a stable output is deterministic. The classifier is the only
 * place that decides, so the tick and the repair command agree.
 */
export function classifyFinalGateFailure(summary: string, output: string): "transient" | "deterministic" {
  const text = `${summary}\n${output}`.toLowerCase();
  if (
    /(timed out|timeout|exceeded|killed|sigterm|sigkill|infrastructure|no assertion|econnreset|econnrefused)/.test(text)
  ) {
    return "transient";
  }
  return "deterministic";
}

function gitText(root: string, args: readonly string[]): string | null {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return run.exitCode === 0 ? run.stdout.toString().trim() : null;
}

function finalGateHead(plan: PlanRow, root: string): string | null {
  return plan.branch ? gitText(root, ["rev-parse", "--verify", plan.branch]) : null;
}

function backoffMs(attempts: number): number {
  return Math.min(8 * 60_000, 15_000 * 2 ** attempts) * Math.random();
}

export async function runFinalGates(host: FinalGateHost): Promise<number> {
  const now = host.now;
  const plans = rowsOf<PlanRow>(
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
    const criteria = parseJson<AcceptanceCriterion[]>(plan.final_check_json, []);
    const { recordedCriteria, rest } = splitRecorded(criteria);
    const attemptsRow = rowOf<{ n: number }>(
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
      { db: host.db, owner: host.ownerId, now: () => host.now },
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
        const verdict = host.checkTarget(workspace.root_path, { ref: plan.branch ? (head ?? plan.branch) : null });
        if (!isPassingState(verdict.state)) {
          const summary = summarizeVerdict(verdict);
          const output = formatVerdict(verdict);
          const kind = classifyCheckFailure(verdict.state, attempts);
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
        let recordedFailure: string | null = null;
        if (recordedCriteria.length > 0) {
          const evidence = await captureEvidence({
            // Conductor's own record, kept where the agent cannot rewrite it.
            outputRoot: join(workspaceStateDir(workspace.root_path), "evidence", "plans"),
            stepId: plan.id,
            runId: "final",
            cwd: workspace.root_path,
            now,
            commands: recordedCommandSpecs(recordedCriteria, workspace.root_path),
          });
          recordedFailure = recordedExitFailure(
            recordedCriteria,
            evidence.manifest.commands.map((command) => command.exitCode),
          );
        }
        if (recordedCriteria.length === 0) {
          const tapePath = terminalDemoClaim(criteria);
          if (tapePath) recordedFailure = `terminal demo claims a cast that is missing: ${tapePath}`;
        }
        const acceptance = await runAcceptance(rest, {
          workspaceRoot: workspace.root_path,
          db: host.db,
          maxOutputBytes: host.config.tuning.verifyOutputBytes,
        });
        const hasPassed = acceptance.hasPassed && recordedFailure === null;
        const summary = recordedFailure ?? acceptance.failureSummary;
        if (hasPassed) {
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
    if (effectRun.status === "busy") {
      const lastWaitingAudit = rowOf<{ at: number | null }>(
        host.db
          .query("SELECT MAX(at) AS at FROM audit_log WHERE action = ? AND entity_id = ?")
          .get("plan.final_check_waiting", plan.id),
      );
      if (!lastWaitingAudit?.at || now - lastWaitingAudit.at >= 60_000) {
        audit(host.db, now, "system", "plan.final_check_waiting", "plan", plan.id, undefined, {
          reason: "waiting_for_capacity",
          gate: "final-gate",
        });
      }
    }
    const finalRow = rowOf<{ final_check_status: string; final_check_kind: string | null }>(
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

interface FinalFailure {
  readonly planId: string;
  readonly kind: "transient" | "deterministic";
  readonly attempts: number;
  readonly head: string | null;
  readonly summary: string;
  readonly output: string;
  readonly check: Record<string, unknown>;
}

/** How many times a failed final check goes back to the agent before the plan fails. */
export const FINAL_REPAIR_LIMIT = 3;
const FINAL_REPAIR_PREFIX = "final-repair-";
const REPAIR_OUTPUT_CHARS = 6000;

/**
 * A transient failure schedules a retry. A deterministic one goes back to the
 * agent: Conductor adds a repair step carrying the exact failure, whose
 * acceptance is the plan's own final criteria, and the gate runs again once it
 * is done. Nobody is asked. Only after FINAL_REPAIR_LIMIT repairs does the
 * plan fail, with the last failure recorded as the reason. The Conductor check
 * and the plan's own criteria record failures the same way.
 */
function recordFinalFailure(
  host: FinalGateHost,
  context: { readonly token: number; isCurrent(): boolean },
  failure: FinalFailure,
): void {
  const now = host.now;
  const outputHash = hashString(failure.output);
  if (failure.kind === "transient") {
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
  tx(host.db, () => {
    if (!context.isCurrent()) return;
    const repairCount = finalRepairCount(host.db, failure.planId);
    if (repairCount < FINAL_REPAIR_LIMIT) {
      const plan = rowOf<{ final_check_json: string | null; status: string }>(
        host.db.query("SELECT final_check_json, status FROM plans WHERE id = ?").get(failure.planId),
      );
      if (plan?.status !== "active") return;
      const criteria = parseJson<AcceptanceCriterion[]>(plan.final_check_json, []);
      const step = addPlanStep(host.db, {
        planId: failure.planId,
        key: `${FINAL_REPAIR_PREFIX}${repairCount + 1}`,
        title: "Make the final check pass",
        description: repairBrief(failure, criteria),
        acceptance: criteria,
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
        effectToken: context.token,
        attempt: failure.attempts,
        round: repairCount + 1,
        stepId: step.id,
        check: failure.check,
      });
      return;
    }
    host.db
      .query(
        `UPDATE plans SET final_check_status = 'failed', final_check_kind = 'deterministic',
           final_check_attempts = ?, final_check_next_retry_at = NULL, final_check_head = ?,
           final_check_output_hash = ?, status = 'blocked', updated_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(failure.attempts, failure.head, outputHash, now, failure.planId);
    audit(host.db, now, "system", "plan.final_check_failed", "plan", failure.planId, undefined, {
      summary: failure.summary,
      output: failure.output,
      effectToken: context.token,
      attempt: failure.attempts,
      check: failure.check,
    });
  });
}

/** Repair steps Conductor already added for this plan's final check. */
function finalRepairCount(db: Database, planId: string): number {
  return (
    rowOf<{ n: number }>(
      db
        .query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ? AND key LIKE ?")
        .get(planId, `${FINAL_REPAIR_PREFIX}%`),
    )?.n ?? 0
  );
}

/** The exact failure, as the agent's next task. */
function repairBrief(failure: FinalFailure, criteria: readonly AcceptanceCriterion[]): string {
  const output =
    failure.output.length > REPAIR_OUTPUT_CHARS ? failure.output.slice(-REPAIR_OUTPUT_CHARS) : failure.output;
  return [
    "Every step passed, but the plan's final check failed on the merged work. Fix the cause so the final check passes.",
    "Do not weaken, skip or delete a check or a test; fix the code.",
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
  const existingVideo = rowOf<{ id: string }>(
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
    for (const criterion of parseJson<AcceptanceCriterion[]>(step.acceptance_json, [])) {
      if (criterion.kind !== "artifact" || !/\.png$/i.test(criterion.path)) continue;
      const path = resolveInside(root, criterion.path);
      if (!existsSync(path) || seen.has(path)) continue;
      seen.add(path);
      frames.push(path);
    }
  }
  if (frames.length < 2) {
    audit(host.db, host.now, "system", "plan.video_skipped", "plan", planId, undefined, {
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
    audit(host.db, host.now, "system", "plan.video_recorded", "plan", planId, undefined, {
      path: video.path,
      bytes: video.bytes,
      durationMs: video.durationMs,
      attempt,
      effectToken,
    });
  } catch (error) {
    audit(host.db, host.now, "system", "plan.video_skipped", "plan", planId, undefined, {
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
