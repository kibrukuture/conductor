import type { ComposedPrompt } from "#src/agent/prompt.ts";
import type { Skill } from "#src/agent/skills.ts";
import * as approvalFlow from "#src/capabilities/approvals/index.ts";
import * as compactionLifecycle from "#src/capabilities/compaction/index.ts";
import { withEffect } from "#src/capabilities/effects/index.ts";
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
  reapWorktrees,
  reconcileStaleRuns,
  reconcileUncertain,
  recover,
  recoverInterruptedAttempts,
  startStep,
  type TickLoop,
  type TickResult,
} from "#src/capabilities/runs/index.ts";
import { allocateSeat, getActiveSeatForPlan } from "#src/capabilities/sessions/application/seat.ts";
import * as sessionAttachment from "#src/capabilities/sessions/index.ts";
import { rematerializeLostSessions } from "#src/capabilities/sessions/index.ts";
import { advanceStewardState } from "#src/capabilities/steward/index.ts";
import { finishCandidates } from "#src/capabilities/truth/adapters/finish-candidates.ts";
import { requeueStaleSteps } from "#src/capabilities/truth/application/reconcile-stale.ts";
import {
  type FinishPorts,
  finishPlan,
  GitHubPullRequestPort,
  GitPlanRepo,
  reconcileTruth,
} from "#src/capabilities/truth/index.ts";
import { failFinish } from "#src/engine/domain.ts";
import { ServicePlans } from "#src/engine/service-plans.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { SessionPool } from "#src/runtime/pool.ts";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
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

  /**
   * The loop closes itself: a plan whose steps and final check are green opens
   * its PR, waits for the gate across ticks, merges, records and deletes its
   * branch. Nothing ends waiting for a human to press finish.
   */
  async finishReadyPlans(ports?: FinishPorts): Promise<number> {
    const planIds = finishCandidates(this.db, this.now);
    let finished = 0;
    for (const planId of planIds) {
      const plan = planLifecycle.getPlan(this.db, planId);
      if (!plan?.branch) continue;
      const repo = ports?.repo ?? new GitPlanRepo(this.workspaceRoot);
      const port = ports?.port ?? new GitHubPullRequestPort(this.workspaceRoot);
      const head = repo.branchHead(plan.branch);
      const finishRow = rowOf<{ attempts: number; last_head: string | null }>(
        this.db.query("SELECT attempts, last_head FROM plan_finish WHERE plan_id = ?").get(planId),
      );
      // A failed finish retries only when the head moved: the old gate failure
      // is stale for a new commit, and the same head would loop.
      if (plan.finish_status === "failed" && head !== null && finishRow?.last_head === head) continue;
      const key = `finish:${planId}:${head ?? "no-head"}:${(finishRow?.attempts ?? 0) + 1}`;
      const effectRun = await withEffect(
        { db: this.db, owner: this.ownerId, now: () => this.now },
        {
          kind: "finish",
          entityId: planId,
          idempotencyKey: key,
          ttlMs: 10 * 60_000,
          heartbeatMs: 30_000,
          maxAttempts: 1,
          classify: () => "transient",
        },
        async () =>
          finishPlan({
            db: this.db,
            planId,
            now: this.now,
            port,
            repo,
            waitMs: 0,
          }),
      );
      if (effectRun.status === "failed") {
        // A thrown provider error is a classified finish refusal: retryable
        // unless it names a credential. It never crashes the tick.
        failFinish(this.db, planId, this.now, "unmerged", "finish", effectRun.reason);
      } else if (effectRun.status === "done" && effectRun.outcome?.merged) {
        finished++;
      }
    }
    return finished;
  }

  /**
   * The Steward phase. It observes the one workspace slot and either waits,
   * proves the handed-off plan landed, or activates one next draft.
   */
  async advanceStewardState(): Promise<number> {
    return advanceStewardState(this);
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

  /** Reaps worktrees whose run, step or plan has reached a terminal state. */
  reapWorktrees(now = this.now): number {
    return reapWorktrees(this.db, { root: this.workspaceRoot, now });
  }

  /** A stale verdict cannot sit forever: requeue it for repair. */
  requeueStaleSteps(now = this.now): number {
    return requeueStaleSteps(this.db, now);
  }

  /** One seat per active plan, up to the workspace seat quota. */
  async allocateSeats(_now = this.now): Promise<number> {
    if (!this.config.policy.seatAllocation) return 0;
    const plans = rowsOf<{ id: string }>(
      this.db
        .query(
          "SELECT id FROM plans WHERE status = 'active' AND plan_version = version ORDER BY priority DESC, created_at LIMIT 50",
        )
        .all(),
    );
    const maxSeats = this.config.budgets?.workspace?.maxConcurrent ?? 2;
    let allocationCount = 0;
    for (const plan of plans) {
      if (getActiveSeatForPlan(this.db, plan.id)) continue;
      const seatCount = rowOf<{ count: number }>(
        this.db.query("SELECT COUNT(*) AS count FROM seats WHERE released_at IS NULL").get(),
      );
      if ((seatCount?.count ?? 0) >= maxSeats) break;
      try {
        await allocateSeat(this, plan.id);
        allocationCount += 1;
      } catch (error) {
        this.logger.warn("seat allocation failed", { planId: plan.id, error: String(error) });
      }
    }
    return allocationCount;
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
