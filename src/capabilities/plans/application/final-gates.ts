import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AcceptanceCriterion, runAcceptance } from "#src/agent/verify.ts";
import type { PlanRow } from "#src/capabilities/plans/domain/plan.ts";
import { captureEvidence } from "#src/capabilities/truth/index.ts";
import { recordCompletionVideo } from "#src/capabilities/visual/index.ts";
import { audit, evaluatePlan, getWorkspace, setFinalCheckStatus } from "#src/engine/domain.ts";
import { getPlanSteps, getSession } from "#src/engine/store.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { parseJson, rows as rowsOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { resolveInside } from "#src/shared/fs.ts";
import { includeRepoGate } from "#src/shared/gates.ts";
import type { Logger } from "#src/shared/logging.ts";

/** The state a plan-level final check reads. */
export interface FinalGateHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly logger: Logger;
}

export async function runFinalGates(host: FinalGateHost): Promise<number> {
  const now = host.now;
  const plans = rowsOf<PlanRow>(
    host.db.query("SELECT * FROM plans WHERE status = 'active' AND final_check_status IN ('none','pending')").all(),
  );
  let ran = 0;
  for (const plan of plans) {
    const steps = getPlanSteps(host.db, plan.id);
    const isSettled = steps.every((s) => s.status === "done" || s.status === "cancelled");
    if (!isSettled) continue;
    const session = getSession(host.db, plan.session_id);
    const workspace = session ? getWorkspace(host.db, session.workspace_id) : null;
    if (!workspace) continue;
    const criteria = includeRepoGate(
      parseJson<AcceptanceCriterion[]>(plan.final_check_json, []),
      host.config.policy.repoGateCommand,
    );
    const recordedCriteria = criteria.filter(
      (criterion): criterion is Extract<AcceptanceCriterion, { kind: "command" }> =>
        criterion.kind === "command" && criterion.record === true,
    );
    const rest = criteria.filter((criterion) => !(criterion.kind === "command" && criterion.record === true));
    let recordedFailure: string | null = null;
    if (recordedCriteria.length > 0) {
      const evidence = await captureEvidence({
        outputRoot: join(workspace.root_path, ".conductor", "evidence", "plans"),
        stepId: plan.id,
        runId: "final",
        cwd: workspace.root_path,
        now,
        commands: recordedCriteria.map((criterion) => ({
          command: criterion.command,
          ...(criterion.cwd ? { cwd: criterion.cwd } : {}),
          ...(criterion.timeoutMs ? { timeoutMs: criterion.timeoutMs } : {}),
          record: true,
        })),
      });
      recordedCriteria.forEach((criterion, index) => {
        const exitCode = evidence.manifest.commands[index]?.exitCode ?? null;
        if (exitCode !== (criterion.expectedExit ?? 0)) {
          recordedFailure = `recorded command exited ${String(exitCode)}: ${criterion.command}`;
        }
      });
    }
    if (recordedCriteria.length === 0) {
      const tapePath = terminalDemoClaim(criteria);
      if (tapePath) recordedFailure = `terminal demo claims a cast that is missing: ${tapePath}`;
    }
    const acceptance = await runAcceptance(rest, {
      workspaceRoot: workspace.root_path,
      maxOutputBytes: host.config.tuning.verifyOutputBytes,
    });
    const hasPassed = acceptance.hasPassed && recordedFailure === null;
    ran++;
    if (hasPassed) await recordPlanVideo(host, plan.id, workspace.root_path);
    tx(host.db, () => {
      if (hasPassed) {
        setFinalCheckStatus(host.db, plan.id, "passed", now);
        evaluatePlan(host.db, plan.id, now);
        audit(host.db, now, "system", "plan.final_check_passed", "plan", plan.id);
      } else {
        setFinalCheckStatus(host.db, plan.id, "failed", now);
        host.db
          .query("UPDATE plans SET status = 'blocked', updated_at = ? WHERE id = ? AND status = 'active'")
          .run(now, plan.id);
        audit(host.db, now, "system", "plan.final_check_failed", "plan", plan.id, undefined, {
          summary: recordedFailure ?? acceptance.failureSummary,
          output: acceptance.outputTail,
        });
      }
    });
    host.logger.info("final gate ran", { planId: plan.id, hasPassed });
  }
  return ran;
}

/**
 * The completion clip is built from the image artifacts the steps actually
 * produced. With fewer than two frames there is no clip, and the plan still
 * closes on its manual proof; the audit records which path was taken.
 */
async function recordPlanVideo(host: FinalGateHost, planId: string, root: string): Promise<void> {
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
    });
    return;
  }
  try {
    const fps = Math.max(0.1, Math.min(2, frames.length / 20));
    const video = await recordCompletionVideo({
      frames,
      outputPath: join(root, ".conductor", "videos", `${planId}.mp4`),
      fps,
      minSeconds: 15,
      maxSeconds: 45,
    });
    audit(host.db, host.now, "system", "plan.video_recorded", "plan", planId, undefined, {
      path: video.path,
      bytes: video.bytes,
      durationMs: video.durationMs,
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
