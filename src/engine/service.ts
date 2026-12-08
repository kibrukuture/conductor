import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Classification } from "#src/agent/classifier.ts";
import type { ComposedPrompt } from "#src/agent/prompt.ts";
import { loadSkills, type Skill } from "#src/agent/skills.ts";
import * as approvalFlow from "#src/capabilities/approvals/index.ts";
import type { CampaignRow, CampaignStatus } from "#src/capabilities/campaigns/index.ts";
import * as campaignLifecycle from "#src/capabilities/campaigns/index.ts";
import * as compactionLifecycle from "#src/capabilities/compaction/index.ts";
import { EngineMaintenance } from "#src/capabilities/compaction/index.ts";
import * as eventLifecycle from "#src/capabilities/events/index.ts";
import { type EventRow, EventStream } from "#src/capabilities/events/index.ts";
import {
  applyModelRouting,
  type ModelCatalogSource,
  type ModelCatalogView,
  type ModelCatalogWithLiveView,
  type ModelSpecInput,
  type ModelValidationView,
  modelCatalog,
  modelCatalogWithLive,
  recordModelFailure,
  recordModelSuccess,
  setModels,
  setRoleModels,
  switchSessionModel,
  validateModel,
} from "#src/capabilities/models/index.ts";
import * as planLifecycle from "#src/capabilities/plans/index.ts";
import * as promptComposition from "#src/capabilities/plans/index.ts";
import {
  advanceDelegations,
  type PlanRow,
  reconcileOrphanedSteps,
  runFinalGates,
  type StepInput,
  type StepRow,
  verifyPendingSteps,
  verifyStep,
} from "#src/capabilities/plans/index.ts";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import {
  dispatchReadySteps,
  getActiveRunForSession,
  pollRuntime,
  type RecoveryReport,
  type RunRow,
  reapStalledRuns,
  reapTimedOutRuns,
  reconcileStaleRuns,
  reconcileUncertain,
  recover,
  startStep,
  TickLoop,
  type TickResult,
} from "#src/capabilities/runs/index.ts";
import * as sessionAttachment from "#src/capabilities/sessions/index.ts";
import {
  rematerializeLostSessions,
  SessionAuth,
  type SessionMode,
  type SessionRow,
} from "#src/capabilities/sessions/index.ts";
import { reconcileTruth } from "#src/capabilities/truth/index.ts";
import { type EngineApi, engineApi } from "#src/engine/api.ts";
import { type ApprovalRow, audit, type getWorkspace } from "#src/engine/domain.ts";
import { buildHandlers } from "#src/engine/handlers.ts";
import { createRunPort } from "#src/engine/run-port.ts";
import { ConnectionHealth } from "#src/runtime/health.ts";
import type { Integration, NormalizedEvent } from "#src/runtime/integrations.ts";
import type { Notifier } from "#src/runtime/notify.ts";
import type { OAuthSession } from "#src/runtime/oauth.ts";
import { SessionPool } from "#src/runtime/pool.ts";
import type { ModelTarget, RuntimeAdapter, RuntimeEvent } from "#src/runtime/runtime.ts";
import { missingRuntime } from "#src/runtime/runtime.ts";
import { type ConductorConfig, DEFAULT_CONFIG } from "#src/shared/config.ts";
import { type Clock, systemClock } from "#src/shared/core.ts";
import type { Database } from "#src/shared/db.ts";
import { jsonLogger, type Logger, silentLogger } from "#src/shared/logging.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";
import { type SoundPlayer, silentSound } from "#src/telemetry/sound.ts";
import type { Tracer } from "#src/telemetry/tracing.ts";

export type { Logger };
export { jsonLogger, silentLogger };

export const VERDICT_DIR = ".conductor/verdicts";
export const APPROACH_STEP_KEY = "__approach";
export const APPROACH_FILE = ".conductor/approach.md";

import type { ConductorOptions } from "#src/engine/service-options.ts";

export { parseCompletion } from "#src/agent/planner.ts";
export { normalizeRuntimeType } from "#src/capabilities/events/index.ts";
export { kindRole, nextEffort } from "#src/capabilities/models/index.ts";
export type { AttachmentResult } from "#src/capabilities/sessions/index.ts";
export type { ConductorOptions };

// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: every interface member is installed by Object.assign(Conductor.prototype, engineApi) at the bottom of this file.
export class Conductor {
  readonly db: Database;
  readonly clock: Clock;
  readonly config: ConductorConfig;
  readonly configPath?: string;
  readonly modelCatalogSource?: ModelCatalogSource;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly integrations: Integration[];
  readonly ownerId: string;
  readonly workspaceRoot: string;
  readonly judge?: ConductorOptions["judge"];
  readonly logger: Logger;
  readonly notifiers: Notifier[];
  readonly skills: Skill[];
  readonly pool: SessionPool;
  readonly health: ConnectionHealth;
  readonly metrics?: Metrics;
  readonly sound: SoundPlayer;
  readonly tracer?: Tracer;
  readonly reauthOAuth?: (capture: (url: string) => void) => OAuthSession;
  readonly reauthMintCode?: () => { code: string; expiresAt: string };
  readonly handlers: Record<string, (event: EventRow, now: number) => void> = {};
  readonly runs: RunPort;
  readonly maintenance: EngineMaintenance;
  readonly sessionAuth: SessionAuth;
  readonly tickLoop: TickLoop;
  readonly eventStream: EventStream;

  constructor(options: ConductorOptions) {
    this.db = options.db;
    this.clock = options.clock ?? systemClock;
    // Each instance owns its config: a model switch or an MCP update in one
    // Conductor must not leak into another instance or the exported default.
    this.config = structuredClone(options.config ?? DEFAULT_CONFIG);
    this.runtime = options.runtime ?? (missingRuntime() as RuntimeAdapter);
    this.runtimes = { [this.runtime.id]: this.runtime, ...(options.runtimes ?? {}) };
    this.integrations = options.integrations ?? [];
    this.ownerId = options.ownerId ?? `conductor:${process.pid}:${Date.now()}`;
    this.workspaceRoot = options.workspaceRoot ?? this.config.workspaceRoot ?? process.cwd();
    this.judge = options.judge;
    this.logger = options.logger ?? silentLogger;
    this.notifiers = options.notifiers ?? [];
    this.skills = this.config.skills.dir ? loadSkills(resolve(this.workspaceRoot, this.config.skills.dir)) : [];
    this.pool = new SessionPool(this.config.pool.maxIdle);
    this.health = new ConnectionHealth({
      intervalMs: this.config.auth.healthIntervalMs,
      maxBackoffMs: this.config.auth.maxBackoffMs,
    });
    this.metrics = options.metrics;
    this.sound = options.sound ?? silentSound;
    this.tracer = options.tracer;
    this.reauthOAuth = options.reauthOAuth;
    this.reauthMintCode = options.reauthMintCode;
    this.configPath = options.configPath;
    this.modelCatalogSource = options.modelCatalog;
    this.runs = createRunPort(this.db);
    this.maintenance = new EngineMaintenance(this);
    this.sessionAuth = new SessionAuth(this);
    this.tickLoop = new TickLoop(this);
    this.eventStream = new EventStream(this);
    this.handlers = buildHandlers(this);
  }

  get now(): number {
    return this.clock.now();
  }

  async proposePlan(input: Parameters<typeof planLifecycle.proposePlan>[1]): Promise<{
    requestId: string;
    promptHash: string;
  }> {
    return planLifecycle.proposePlan(this, input);
  }

  async planNewTasks(limit = 10): Promise<number> {
    return planLifecycle.planNewTasks(this, limit);
  }

  /** Applies the agent's planning reply: a validated draft, or a recorded failure. */

  startCampaign(input: Parameters<typeof campaignLifecycle.startCampaign>[1]): CampaignRow {
    return campaignLifecycle.startCampaign(this, input);
  }

  async advanceCampaigns(): Promise<number> {
    return campaignLifecycle.advanceCampaigns(this);
  }

  /** Gives the planner the goal, what is finished, and how to stop. */

  stopCampaign(campaignId: string, reason = "stopped by user"): CampaignRow {
    return campaignLifecycle.stopCampaign(this, campaignId, reason);
  }

  listCampaigns(status?: CampaignStatus): CampaignRow[] {
    return campaignLifecycle.listCampaignLifecycle(this, status);
  }

  requestApproval(input: Parameters<typeof approvalFlow.requestApproval>[1]): ApprovalRow {
    return approvalFlow.requestApproval(this, input);
  }

  async notifyApproval(approvalId: string): Promise<void> {
    return approvalFlow.notifyApproval(this, approvalId);
  }

  deliverWriteBack(planId: string, taskId: string): Promise<void> {
    return planLifecycle.deliverWriteBack(this, planId, taskId);
  }

  // ------------------------------------------------------------- workspaces

  registerWorkspace(input: { name: string; rootPath: string; policy?: unknown }): ReturnType<typeof getWorkspace> {
    return sessionAttachment.registerWorkspace(this, input);
  }

  ensureSession(input: Parameters<typeof sessionAttachment.ensureSession>[1]): SessionRow {
    return sessionAttachment.ensureSession(this, input);
  }

  setMode(sessionId: string, mode: SessionMode): SessionRow {
    return sessionAttachment.setMode(this, sessionId, mode);
  }

  // ------------------------------------------------------- classification

  classifyRequest(request: string, options: { mode?: SessionMode; autoAccept?: boolean } = {}): Classification {
    return sessionAttachment.classifyRequest(this, request, options);
  }

  requestAttachment(sessionId: string, request: string): sessionAttachment.AttachmentResult {
    return sessionAttachment.requestAttachment(this, sessionId, request);
  }

  attachSession(sessionId: string, actor: string): void {
    sessionAttachment.attachSession(this, sessionId, actor);
  }

  detachSession(sessionId: string, actor: string): void {
    sessionAttachment.detachSession(this, sessionId, actor);
  }

  promote(sessionId: string, request: string, actor: string): Classification {
    return sessionAttachment.promote(this, sessionId, request, actor);
  }

  issueApprovalToken(input: Parameters<typeof approvalFlow.issueApprovalToken>[1]): {
    approval: ApprovalRow;
    token: string;
  } {
    return approvalFlow.issueApprovalToken(this, input);
  }

  consumeApprovalToken(token: string, kinds: string[]): ApprovalRow {
    return approvalFlow.consumeToken(this, token, kinds);
  }

  requireDestructiveToken(
    token: string | undefined,
    kinds: string[],
    request: { planId?: string | null; stepId?: string | null; sessionId?: string | null; payload: unknown },
  ): ApprovalRow {
    return approvalFlow.requireDestructive(this, token, kinds, request);
  }

  updatePlan(planId: string, input: { title?: string; goal?: string; steps: StepInput[] }, actor: string): PlanRow {
    return planLifecycle.updatePlan(this, planId, input, actor);
  }

  async decide(
    approvalId: string,
    decision: "approved" | "denied",
    decidedBy: string,
    reason?: string,
  ): Promise<ApprovalRow & { token?: string }> {
    return planLifecycle.decide(this, approvalId, decision, decidedBy, reason);
  }

  // ----------------------------------------------------------------- plans

  createPlan(input: Parameters<typeof planLifecycle.createPlan>[1]): PlanRow {
    return planLifecycle.createPlan(this, input);
  }

  submitPlan(planId: string): { plan: PlanRow; approval: ApprovalRow | null } {
    return planLifecycle.submitPlan(this, planId);
  }

  approvePlan(planId: string, decidedBy: string, reason?: string): Promise<ApprovalRow> {
    return planLifecycle.approvePlan(this, planId, decidedBy, reason);
  }

  pausePlan(planId: string): PlanRow {
    return planLifecycle.pausePlan(this, planId);
  }

  resumePlan(planId: string): PlanRow {
    return planLifecycle.resumePlan(this, planId);
  }

  cancelPlan(planId: string, reason?: string): PlanRow {
    return planLifecycle.cancelPlan(this, planId, reason);
  }

  unblockStep(stepId: string): StepRow {
    return planLifecycle.unblockStep(this, stepId);
  }

  // ----------------------------------------------------------------- events

  ingestRuntimeEvent(event: RuntimeEvent, now = this.now): boolean {
    return eventLifecycle.ingestRuntimeEvent(this.db, event, now);
  }

  ingestIntegrationEvent(event: NormalizedEvent, now = this.now): boolean {
    return eventLifecycle.ingestIntegrationEvent(this.db, event, now);
  }

  async processOutbox(limit = this.config.tuning.outboxBatch): Promise<number> {
    return eventLifecycle.processOutbox(this, limit);
  }

  async pollRuntime(): Promise<RuntimeEvent[]> {
    return pollRuntime(this.db, this.runtime);
  }

  startEventStream(): void {
    this.eventStream.start();
  }

  stopEventStream(): void {
    this.eventStream.stop();
  }

  get streaming(): boolean {
    return this.eventStream.streaming;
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
  modelCatalog(): ModelCatalogView {
    return modelCatalog(this);
  }

  /** Changes routing for this process. The CLI persists it to conductor.json. */
  setRoleModels(role: "plan" | "execute" | "review", models: ModelSpecInput[]): void {
    setRoleModels(this, role, models);
  }

  async modelCatalogWithLive(): Promise<ModelCatalogWithLiveView> {
    return modelCatalogWithLive(this);
  }

  async validateModel(model: string, variant?: string): Promise<ModelValidationView> {
    return validateModel(this, model, variant);
  }

  async setModels(input: Parameters<typeof setModels>[1]): Promise<ModelCatalogWithLiveView> {
    return setModels(this, input);
  }

  /** Lets an agent change the model of its own session mid-run. */
  /** Lets an agent change the model of its own session mid-run. */
  async switchSessionModel(sessionId: string, spec: ModelTarget): Promise<void> {
    return switchSessionModel(this, sessionId, spec);
  }

  recordModelFailure(model: string, now: number): void {
    recordModelFailure(this, model, now);
  }

  recordModelSuccess(model: string, now: number): void {
    recordModelSuccess(this, model, now);
  }

  /**
   * Picks the model for a step: an explicit step model first, then the healthy
   * candidates for the step's role. A candidate that refuses to switch is
   * cooled down and the next one is tried, so one dead model never blocks work.
   */
  async applyModelRouting(step: StepRow, session: SessionRow, now: number): Promise<string | null> {
    return applyModelRouting(this, step, session, now);
  }

  // ---------------------------------------------------------------- tick

  /** Sounds once per finished turn and once per terminal plan, based on what changed since the tick started. */

  /** The evidence the compaction decision is made from. */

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

  activeRunForSession(sessionId: string): RunRow | null {
    return getActiveRunForSession(this.db, sessionId);
  }

  // ---------------------------------------------------------- integrations

  // -------------------------------------------------------------- lifecycle

  private killPath(): string {
    return join(this.workspaceRoot, ".conductor", "KILL");
  }

  isKilled(): boolean {
    return process.env.CONDUCTOR_KILL === "1" || existsSync(this.killPath());
  }

  stop(reason: string, actor = "cli"): void {
    const now = this.now;
    mkdirSync(join(this.workspaceRoot, ".conductor"), { recursive: true });
    writeFileSync(this.killPath(), reason);
    audit(this.db, now, actor, "daemon.stopped", "workspace", this.workspaceRoot, undefined, { reason });
  }

  resume(actor = "cli"): void {
    rmSync(this.killPath(), { force: true });
    audit(this.db, this.now, actor, "daemon.resumed", "workspace", this.workspaceRoot);
  }

  recordPlanOutcomes(now = this.now): number {
    return this.maintenance.recordPlanOutcomes(now);
  }

  /** `PRAGMA optimize` once a day keeps the planner statistics fresh. */
  optimizeDatabase(now = this.now): boolean {
    return this.maintenance.optimizeDatabase(now);
  }

  consolidateMemories(now = this.now): { duplicates: number; stale: number; overflow: number } {
    return this.maintenance.consolidateMemories(now);
  }

  pruneHistory(now = this.now): { events: number; audit: number; outbox: number } {
    return this.maintenance.pruneHistory(now);
  }

  compactionStats(days = 7, now = this.now): ReturnType<EngineMaintenance["compactionStats"]> {
    return this.maintenance.compactionStats(days, now);
  }

  async autoReauthorize(sessionId: string): Promise<boolean> {
    return this.sessionAuth.autoReauthorize(sessionId);
  }

  /** After a successful reauth, blocked steps get a fresh attempt and their plans come back. */
  clearReauthBlocks(sessionId: string, now = this.now): number {
    return this.sessionAuth.clearReauthBlocks(sessionId, now);
  }

  async startT3Login(input: sessionAttachment.T3LoginInput): Promise<sessionAttachment.T3LoginResult> {
    return this.sessionAuth.startT3Login(input);
  }

  /** Read-only views for the agent: recent runs, recent events, currentStep metrics. */

  /** Full-text search over events, plans and steps. */
}

export interface Conductor extends EngineApi {}

Object.assign(Conductor.prototype, engineApi);

export { mintPairingCode } from "#src/capabilities/sessions/index.ts";
