import { z } from "zod";
import type { ComposedPrompt } from "#src/agent/prompt.ts";
import * as approvalFlow from "#src/capabilities/approvals/index.ts";
import { withEffect } from "#src/capabilities/effects/index.ts";
import type { ConductorCheck, ProjectPreparation, ProjectTestRun } from "#src/capabilities/enforcement/index.ts";
import * as planLifecycle from "#src/capabilities/plans/index.ts";
import * as promptComposition from "#src/capabilities/plans/index.ts";
import {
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
  reapStalledRuns,
  reapTimedOutRuns,
  reapWorktrees,
  reconcileStaleRuns,
  reconcileUncertain,
  recover,
  recoverInterruptedAttempts,
  resumeRuntimePauses,
  startStep,
  type TickLoop,
  type TickResult,
} from "#src/capabilities/runs/index.ts";
import * as sessionAttachment from "#src/capabilities/sessions/index.ts";
import { rematerializeLostSessions } from "#src/capabilities/sessions/index.ts";
import { advanceStewardState } from "#src/capabilities/steward/index.ts";
import { finishCandidates } from "#src/capabilities/truth/adapters/finish-candidates.ts";
import { requeueStaleSteps } from "#src/capabilities/truth/application/reconcile-stale.ts";
import type { BroughtBase, FinishRepo } from "#src/capabilities/truth/domain/finish.ts";
import {
  type FinishPorts,
  finishPlan,
  finishPortsFor,
  mainBranch,
  reconcileTruth,
} from "#src/capabilities/truth/index.ts";
import { failFinish, requestFinalCheck } from "#src/engine/domain.ts";
import { ServicePlans } from "#src/engine/service-plans.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import { messageOf } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";
import type { SoundPlayer } from "#src/telemetry/sound.ts";
import type { Tracer } from "#src/telemetry/tracing.ts";

const pullRequestRowSchema = z.object({ number: z.number().nullable() });
const finishReadyPlansRowSchema = z.object({ attempts: z.number(), last_head: z.string().nullable() });

export abstract class ServiceRuntime extends ServicePlans {
  abstract readonly runs: RunPort;
  abstract readonly tickLoop: TickLoop;
  abstract override readonly health: ConnectionHealth;
  abstract override readonly metrics?: Metrics;
  abstract readonly tracer?: Tracer;
  abstract readonly sound: SoundPlayer;
  abstract readonly checkTarget: ConductorCheck;
  abstract readonly prepareProject: ProjectPreparation;
  abstract readonly testTarget: ProjectTestRun;
  readonly provenCommits = new Set<string>();
  /** Whether old code is cleaned up when no order is open. A run for one order leaves it off. */
  canStartCleanUp = false;

  async advanceCleanUp(): Promise<boolean> {
    return planLifecycle.advanceCleanUp(this, { canStart: this.canStartCleanUp });
  }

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
    const planIds = finishCandidates(this.db, this.now());
    let finished = 0;
    for (const planId of planIds) {
      const plan = planLifecycle.getPlan(this.db, planId);
      if (!plan?.branch) continue;
      const { repo, port } = ports ?? finishPortsFor(this.workspaceRoot);
      const head = repo.branchHead(plan.branch);
      const finishRow = checkedRow(
        finishReadyPlansRowSchema,
        this.db.query("SELECT attempts, last_head FROM plan_finish WHERE plan_id = ?").get(planId),
      );
      // A failed finish retries only when the head moved: the old gate failure
      // is stale for a new commit, and the same head would loop.
      if (plan.finish_status === "failed" && head !== null && finishRow?.last_head === head) continue;
      if (head !== null && this.bringBaseInto(planId, plan.branch, repo)) continue;
      // Asked before the attempt starts: an attempt counts as made, and the same commit would not be tried again.
      if (head !== null && !this.provenCommits.has(head)) {
        requestFinalCheck(this.db, planId, head, this.now());
        continue;
      }
      const key = `finish:${planId}:${head ?? "no-head"}:${(finishRow?.attempts ?? 0) + 1}`;
      const effectRun = await withEffect(
        { db: this.db, owner: this.ownerId, now: () => this.now() },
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
            now: this.now(),
            port,
            repo,
            baseRef: mainBranch(this.workspaceRoot),
            isProven: (commit) => this.provenCommits.has(commit),
            waitMs: 0,
          }),
      );
      if (effectRun.status === "failed") {
        // A thrown provider error is a classified finish refusal: retryable
        // unless it names a credential. It never crashes the tick.
        failFinish(this.db, planId, this.now(), "unmerged", "finish", effectRun.reason);
      } else if (effectRun.status === "done" && effectRun.outcome?.merged) {
        finished++;
      } else if (effectRun.status === "done" && effectRun.outcome?.merged === false) {
        if (effectRun.outcome.kind === "gate_failed") await this.repairFailedGate(planId, head, port);
      }
    }
    return finished;
  }

  /**
   * Brings what main gained since the plan started into the plan's branch. True
   * when the branch changed, so the plan is judged again before it is merged.
   */
  private bringBaseInto(planId: string, branch: string, repo: FinishRepo): boolean {
    if (!repo.bringBase) return false;
    const base = mainBranch(this.workspaceRoot);
    let brought: BroughtBase;
    try {
      repo.fetch?.();
      // A plan that is merged already has nothing left to bring in.
      const head = repo.branchHead(branch);
      if (head && repo.isAncestor(head, `origin/${base}`)) return false;
      brought = repo.bringBase(branch, base);
    } catch (error) {
      failFinish(this.db, planId, this.now(), "unmerged", "base", messageOf(error));
      return true;
    }
    if (brought.kind === "current") return false;
    // From here on the plan answers for what it changed on top of today's main.
    this.db
      .query("UPDATE plans SET base_commit = ?, updated_at = ? WHERE id = ?")
      .run(brought.base, this.now(), planId);
    if (brought.kind === "joined") {
      requestFinalCheck(this.db, planId, brought.head, this.now());
      return true;
    }
    planLifecycle.sendBackFinish(this, {
      planId,
      head: brought.head,
      title: `Put the plan's work back on top of ${base}`,
      opening: `While this plan was built, ${base} changed the same lines. The files below now hold the version of ${base}, without this plan's work. Put the plan's work back into them so that both are kept; the patch shows what the plan had changed.`,
      summary: `${brought.paths.length} file(s) were changed on both sides: ${brought.paths.join(", ")}`,
      output: brought.patch,
    });
    return true;
  }

  /** A check that failed on GitHub goes back to the agent with its log. */
  private async repairFailedGate(planId: string, head: string | null, port: FinishPorts["port"]): Promise<void> {
    const log = (await port.gateLog?.(this.pullRequestOf(planId))) ?? "";
    planLifecycle.sendBackFinish(this, {
      planId,
      head,
      title: "Make the project's checks on GitHub pass",
      opening:
        "Conductor's own check passed, but a check of this project on GitHub failed. Its files are protected: fix the work, not the check.",
      summary: "the pull request's checks failed",
      output: log || "GitHub gave no log. Read the workflow files in .github and run what they run.",
    });
  }

  private pullRequestOf(planId: string): number {
    const row = checkedRow(
      pullRequestRowSchema,
      this.db
        .query("SELECT json_extract(finish_pr_json, '$.number') AS number FROM plan_finish WHERE plan_id = ?")
        .get(planId),
    );
    return row?.number ?? 0;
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

  /** Recalled memories for a step, rendered and capped by memory.maxTokens. */

  composeForStep(step: StepRow, plan: PlanRow, options: { hasContextPressure?: boolean } = {}): ComposedPrompt {
    return promptComposition.composeForStep(this, step, plan, options);
  }

  async dispatchReadySteps(limit = this.config.tuning.dispatchBatch): Promise<number> {
    return dispatchReadySteps(this, limit);
  }

  async startStep(stepId: string): Promise<boolean> {
    return startStep(this, stepId);
  }

  async escalateBlockedSteps(): Promise<number> {
    return promptComposition.escalateBlockedSteps(this, (step) => planLifecycle.reviewStep(this, step));
  }

  takeLostThread(): boolean {
    return this.health.takeLostThread();
  }

  resumeRuntimePauses(): number {
    return resumeRuntimePauses(this);
  }

  /** The configured role catalog plus the health of every model seen. */

  enqueueWriteBacks(now = this.now()): number {
    return planLifecycle.enqueueWriteBacks(this, now);
  }

  async probeRuntimeHealth(now = this.now()): Promise<number> {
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
    return recoverInterruptedAttempts(this.db, this.now());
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

  /** A step left running with no live run goes back to repair (or blocks). */
  reconcileOrphanedSteps(): number {
    return reconcileOrphanedSteps(this);
  }

  /** Reaps worktrees whose run, step or plan has reached a terminal state. */
  reapWorktrees(now = this.now()): number {
    return reapWorktrees(this.db, { root: this.workspaceRoot, now });
  }

  /** A stale verdict cannot sit forever: requeue it for repair. */
  requeueStaleSteps(now = this.now()): number {
    return requeueStaleSteps(this.db, now);
  }

  async rematerializeLostSessions(): Promise<{ replaced: number; paused: number }> {
    return rematerializeLostSessions(this);
  }

  /** Re-proves every bound done step; a broken claim becomes stale. */
  async reconcileTruth(): Promise<number> {
    const report = await reconcileTruth(this.db, {
      now: this.now(),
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
