import type { ComposedPrompt } from "#src/agent/prompt.ts";
import type { Skill } from "#src/agent/skills.ts";
import * as approvalFlow from "#src/capabilities/approvals/index.ts";
import * as compactionLifecycle from "#src/capabilities/compaction/index.ts";
import * as planLifecycle from "#src/capabilities/plans/index.ts";
import * as promptComposition from "#src/capabilities/plans/index.ts";
import {
  advanceDelegations,
  type PlanRow,
  reconcileOrphanedSteps,
  runFinalGates,
  type StepRow,
  verifyPendingSteps,
  verifyStep,
} from "#src/capabilities/plans/index.ts";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import {
  dispatchReadySteps,
  type RecoveryReport,
  type RunRow,
  reapStalledRuns,
  reapTimedOutRuns,
  reconcileStaleRuns,
  reconcileUncertain,
  recover,
  recoverInterruptedAttempts,
  startStep,
  type TickLoop,
  type TickResult,
} from "#src/capabilities/runs/index.ts";
import * as sessionAttachment from "#src/capabilities/sessions/index.ts";
import { rematerializeLostSessions } from "#src/capabilities/sessions/index.ts";
import { finishPlan, GitHubPullRequestPort, GitPlanRepo, reconcileTruth } from "#src/capabilities/truth/index.ts";
import { audit } from "#src/engine/domain/audit.ts";
import { setPlanFinishStatus } from "#src/engine/domain/plan-status.ts";
import { ServicePlans } from "#src/engine/service-plans.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { SessionPool } from "#src/runtime/pool.ts";
import { rows as rowsOf } from "#src/shared/core.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";
import type { SoundPlayer } from "#src/telemetry/sound.ts";
import type { Tracer } from "#src/telemetry/tracing.ts";

export abstract class ServiceRuntime extends ServicePlans {
  declare readonly pool: SessionPool;
  declare readonly runs: RunPort;
  declare readonly skills: Skill[];
  declare readonly tickLoop: TickLoop;
  declare readonly health: ConnectionHealth;
  declare readonly metrics?: Metrics;
  declare readonly tracer?: Tracer;
  declare readonly sound: SoundPlayer;
  async autoDecideApprovals(limit = 50): Promise<number> {
    return approvalFlow.autoDecideApprovals(this, limit);
  }

  /**
   * The plan-level gate. Every step can pass while the plan as a whole is
   * broken, so a plan that declares a final check is not done until it runs.
   */
  async runFinalGates(): Promise<number> {
    return runFinalGates(this);
  }

  private readonly finishAttempts = new Map<string, number>();

  /**
   * The loop closes itself: a plan whose steps and final check are green opens
   * its PR, waits for the gate across ticks, merges, records and deletes its
   * branch. Nothing ends waiting for a human to press finish.
   */
  async finishReadyPlans(): Promise<number> {
    const candidates = rowsOf<{ id: string }>(
      this.db
        .query(
          `SELECT p.id FROM plans p
           WHERE p.status = 'active' AND p.final_check_status = 'passed' AND p.branch IS NOT NULL
             AND p.base_commit IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM steps s WHERE s.plan_id = p.id AND s.plan_version = p.version
                             AND s.status NOT IN ('done','cancelled'))
             AND NOT EXISTS (SELECT 1 FROM truth_events e WHERE e.event = 'plan.merged'
                             AND json_extract(e.payload_json, '$.planId') = p.id)`,
        )
        .all(),
    );
    let finished = 0;
    for (const entry of candidates) {
      const planId = entry.id;
      const lastAttemptAt = this.finishAttempts.get(planId) ?? 0;
      if (this.now - lastAttemptAt < 30_000) continue;
      this.finishAttempts.set(planId, this.now);
      try {
        const outcome = await finishPlan({
          db: this.db,
          planId,
          now: this.now,
          port: new GitHubPullRequestPort(this.workspaceRoot),
          repo: new GitPlanRepo(this.workspaceRoot),
          waitMs: 0,
        });
        if (outcome.merged) finished++;
      } catch (error) {
        // A thrown provider error must block the plan, never crash the tick or
        // leave the plan active with no record.
        setPlanFinishStatus(this.db, planId, "failed", this.now, {
          check: "finish",
          owner: "owner",
        });
        audit(this.db, this.now, "system", "plan.finish_blocked", "plan", planId, undefined, {
          check: "finish",
          reason: String(error),
        });
      }
    }
    return finished;
  }

  // ---------------------------------------------------------------- verify

  async verifyStep(step: StepRow): Promise<boolean> {
    return verifyStep(this, step);
  }

  async verifyPendingSteps(limit = this.config.tuning.verifyBatch): Promise<number> {
    return verifyPendingSteps(this, limit);
  }

  writePlanDocument(plan: PlanRow, currentStep: StepRow, rootPath: string): string {
    return promptComposition.writePlanDocument(this, plan, currentStep, rootPath);
  }

  /** Recalled memories for a step, rendered and capped by memory.maxTokens. */

  composeForStep(
    step: StepRow,
    plan: PlanRow,
    options: { planDocumentPath?: string; contextPressure?: boolean } = {},
  ): ComposedPrompt {
    return promptComposition.composeForStep(this, step, plan, options);
  }

  async dispatchReadySteps(limit = this.config.tuning.dispatchBatch): Promise<number> {
    return dispatchReadySteps(this, limit);
  }

  async startStep(stepId: string): Promise<boolean> {
    return startStep(this, stepId);
  }

  async escalateBlockedSteps(): Promise<number> {
    return promptComposition.escalateBlockedSteps(this);
  }

  /** The configured role catalog plus the health of every model seen. */

  enqueueWriteBacks(now = this.now): number {
    return planLifecycle.enqueueWriteBacks(this, now);
  }

  checkCanaryOutcome(run: RunRow, payload: Record<string, unknown>, now: number): void {
    compactionLifecycle.checkCanaryOutcome(this, run, payload, now);
  }

  /**
   * The safe-boundary compaction: never while a run is in flight, always
   * recoverable (the tape is untouched), always audited and verified by a canary
   * on the next prompt.
   */

  async probeRuntimeHealth(now = this.now): Promise<number> {
    return sessionAttachment.probeRuntimeHealth(this, now);
  }

  async tick(): Promise<TickResult> {
    return this.tickLoop.tick();
  }

  async recover(): Promise<RecoveryReport> {
    return recover(this);
  }

  /** Repairs a historical interrupt written as a failure; idempotent. */
  recoverInterruptedAttempts(): ReturnType<typeof recoverInterruptedAttempts> {
    return recoverInterruptedAttempts(this.db, this.now);
  }

  async reconcileUncertain(maxAgeMs = this.config.tuning.uncertainReconcileMs): Promise<number> {
    return reconcileUncertain(this, maxAgeMs);
  }

  async reconcileStaleRuns(maxIdleMs = this.config.daemon.staleRunMs): Promise<number> {
    return reconcileStaleRuns(this, maxIdleMs);
  }

  async reapTimedOutRuns(maxRunMs = this.config.daemon.maxRunMs): Promise<number> {
    return reapTimedOutRuns(this, maxRunMs);
  }

  async reapStalledRuns(stallMs = this.config.daemon.stallMs): Promise<number> {
    return reapStalledRuns(this, stallMs);
  }

  advanceDelegations(now = this.now): number {
    return advanceDelegations(this, now);
  }

  /** A step left running with no live run goes back to repair (or blocks). */
  reconcileOrphanedSteps(): number {
    return reconcileOrphanedSteps(this);
  }

  async rematerializeLostSessions(): Promise<{ replaced: number; paused: number }> {
    return rematerializeLostSessions(this);
  }

  /** Re-proves every bound done step; a broken claim becomes stale. */
  async reconcileTruth(): Promise<number> {
    const report = await reconcileTruth(this.db, {
      now: this.now,
      timeoutMs: this.config.acceptance.defaultTimeoutMs,
      maxOutputBytes: this.config.tuning.verifyOutputBytes,
    });
    for (const finding of report.findings) {
      this.logger.warn("step truth drift", {
        stepId: finding.stepId,
        key: finding.key,
        reason: finding.reason,
        detail: finding.detail,
      });
    }
    return report.staleSteps;
  }
}
