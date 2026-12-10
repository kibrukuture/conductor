import type { Database } from "bun:sqlite";
import { expireApprovals } from "#src/capabilities/approvals/index.ts";
import { playSounds } from "#src/capabilities/runs/application/sound.ts";
import type { RuntimeEvent } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, redact } from "#src/shared/core.ts";
import type { Logger } from "#src/shared/logging.ts";
import type { SoundPlayer } from "#src/telemetry/sound.ts";

export interface TickResult {
  events: number;
  outboxProcessed: number;
  approvals: number;
  reconciled: number;
  verified: number;
  dispatched: number;
  truth: number;
  admittedPlans: number;
}

interface MaintenanceLoop {
  dueForConsolidation(now: number): boolean;
  consolidateMemories(now: number): unknown;
}

/** The engine surface one daemon tick drives. */
export interface TickHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly sound: SoundPlayer;
  readonly logger: Logger;
  readonly maintenance: MaintenanceLoop;
  pruneHistory(now: number): unknown;
  recordPlanOutcomes(now: number): unknown;
  heartbeatOwnedLeases(): number;
  checkContextPressure(): Promise<number>;
  pollRuntime(): Promise<RuntimeEvent[]>;
  ingestRuntimeEvent(event: RuntimeEvent, now?: number): boolean;
  probeRuntimeHealth(now: number): Promise<number>;
  processOutbox(limit: number): Promise<number>;
  planNewTasks(): Promise<number>;
  advanceCampaigns(): Promise<number>;
  advancePlanGraph(): Promise<number>;
  advanceDelegations(now: number): number;
  reconcileStaleRuns(): Promise<number>;
  reapStalledRuns(): Promise<number>;
  reapTimedOutRuns(): Promise<number>;
  reconcileUncertain(): Promise<number>;
  reconcileOrphanedSteps(): number;
  reapWorktrees?(now: number): number;
  requeueStaleSteps?(now: number): number;
  allocateSeats?(now: number): Promise<number>;
  reapStaleThreads(now: number): number;
  reconcileTruth(): Promise<number>;
  rematerializeLostSessions(): Promise<{ replaced: number; paused: number }>;
  autoDecideApprovals(): Promise<number>;
  runFinalGates(): Promise<number>;
  finishReadyPlans(): Promise<number>;
  advanceStewardState(): Promise<number>;
  escalateBlockedSteps(): Promise<number>;
  verifyPendingSteps(limit: number): Promise<number>;
  dispatchReadySteps(limit: number): Promise<number>;
  enqueueWriteBacks(now: number): number;
}

/** One daemon tick: maintain, ingest, reconcile, verify, dispatch. */
export class TickLoop {
  private lastReconcileAt = 0;
  private lastTruthAt = 0;

  constructor(private readonly host: TickHost) {}

  async tick(): Promise<TickResult> {
    const now = this.host.now;
    this.host.pruneHistory(now);
    if (this.host.maintenance.dueForConsolidation(now)) this.host.maintenance.consolidateMemories(now);
    this.host.recordPlanOutcomes(now);
    this.host.heartbeatOwnedLeases();
    // A thread marked busy past the stall window is named, not silently waited on.
    this.host.reapStaleThreads(now);
    await this.host.checkContextPressure();
    expireApprovals(this.host.db, now);
    const events = await this.host.pollRuntime();
    let ingested = 0;
    for (const event of events) if (this.host.ingestRuntimeEvent(event, now)) ingested++;
    await this.host.probeRuntimeHealth(now);
    const outboxProcessed = await this.host.processOutbox(this.host.config.tuning.outboxBatch);
    await this.host.planNewTasks();
    await this.host.advanceCampaigns();
    const reconciled =
      this.host.advanceDelegations(now) +
      (await this.host.reconcileStaleRuns()) +
      (await this.host.reapStalledRuns()) +
      (await this.host.reapTimedOutRuns()) +
      (await this.host.reconcileUncertain()) +
      this.host.reconcileOrphanedSteps() +
      (this.host.reapWorktrees?.(now) ?? 0);
    // Session rematerialization used to run only at startup. Tick it too, at a
    // bounded cadence, so a thread that dies mid-run is repaired while running.
    if (now - this.lastReconcileAt >= Math.min(60_000, this.host.config.tuning.uncertainReconcileMs)) {
      this.lastReconcileAt = now;
      await this.host.rematerializeLostSessions();
    }
    let truth = 0;
    if (now - this.lastTruthAt >= this.host.config.tuning.truthReconcileMs) {
      this.lastTruthAt = now;
      this.host.requeueStaleSteps?.(now);
      truth = await this.host.reconcileTruth();
    }
    // A merged dependency releases its claims in truth reconciliation, so the
    // graph admits on the same tick and before dispatch picks a step.
    const admittedPlans = await this.host.advancePlanGraph();
    const approvals = await this.host.autoDecideApprovals();
    await this.host.runFinalGates();
    await this.host.finishReadyPlans();
    // The Steward is one phase, not the tick. A crash or a stale fence is
    // recorded as one structured error and the rest of the tick still runs, so
    // verification and dispatch are never held hostage by the handoff loop.
    try {
      await this.host.advanceStewardState();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.host.logger.error("steward phase failed", {
        phase: "steward",
        error: String(redact(message)),
        code: error instanceof ConductorError ? error.code : "unexpected",
        retryable: error instanceof ConductorError ? error.isRetryable : false,
      });
    }
    await this.host.escalateBlockedSteps();
    await this.host.allocateSeats?.(now);
    const verified = await this.host.verifyPendingSteps(this.host.config.tuning.verifyBatch);
    const dispatched = await this.host.dispatchReadySteps(this.host.config.tuning.dispatchBatch);
    this.host.enqueueWriteBacks(now);
    playSounds(this.host, now);
    return { events: ingested, outboxProcessed, approvals, reconciled, verified, dispatched, truth, admittedPlans };
  }
}
