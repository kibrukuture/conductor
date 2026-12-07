import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as approvalFlow from "./capabilities/approvals";
import type { CampaignRow, CampaignStatus } from "./capabilities/campaigns";
import * as campaignLifecycle from "./capabilities/campaigns";
import * as compactionLifecycle from "./capabilities/compaction";
import {
  checkContextPressure,
  compactSession,
  EngineMaintenance,
  type PressureSignals,
  pressureSignals,
} from "./capabilities/compaction";
import * as eventLifecycle from "./capabilities/events";
import { type EventRow, EventStream } from "./capabilities/events";
import * as leaseLifecycle from "./capabilities/leases";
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
} from "./capabilities/models";
import * as planLifecycle from "./capabilities/plans";
import * as promptComposition from "./capabilities/plans";
import {
  advanceDelegations,
  type PlanRow,
  reconcileOrphanedSteps,
  runFinalGates,
  type StepInput,
  type StepRow,
  verifyPendingSteps,
  verifyStep,
} from "./capabilities/plans";
import * as runLifecycle from "./capabilities/runs";
import {
  beginStepAttempt,
  countRunningRunsForWorkspace,
  dispatchReadySteps,
  finishRunCancelled,
  finishRunFailed,
  finishRunSucceeded,
  finishRunUncertain,
  getActiveRunForSession,
  getRun,
  listRuns,
  markRunRunning,
  pollRuntime,
  type RecoveryReport,
  type RunRow,
  reapStalledRuns,
  reapTimedOutRuns,
  reconcileStaleRuns,
  reconcileUncertain,
  recover,
  settleRunUsage,
  startStep,
  TickLoop,
  type TickResult,
} from "./capabilities/runs";
import type { RunPort } from "./capabilities/runs/application/port";
import { resolveRun } from "./capabilities/runs/application/resolve-run";
import * as sessionAttachment from "./capabilities/sessions";
import { rematerializeLostSessions, SessionAuth, type SessionMode, type SessionRow } from "./capabilities/sessions";
import type { Classification } from "./classifier";
import {
  type ApprovalRow,
  audit,
  cancelPlan,
  type ensureBudget,
  getPlanningRequest,
  type getWorkspace,
  pausePlan,
  type SearchHit,
  type setTaskStatus,
  type TaskRow,
  upsertTask,
} from "./domain";
import { ConnectionHealth } from "./health";
import type { Integration, NormalizedEvent } from "./integrations";
import type { Metrics } from "./metrics";
import type { Notifier } from "./notify";
import type { OAuthClient } from "./oauth";
import { requestFromPayload } from "./policy";
import { SessionPool } from "./pool";
import type { ComposedPrompt } from "./prompt";
import * as readModel from "./read-model";
import type { ModelTarget, RuntimeAdapter, RuntimeEvent } from "./runtime";
import { type ConductorConfig, DEFAULT_CONFIG } from "./shared/config";
import { type Clock, ConductorError, parseJson, systemClock } from "./shared/core";
import type { Database } from "./shared/db";
import { changedFiles as gitChangedFiles } from "./shared/fs";
import { jsonLogger, type Logger, silentLogger } from "./shared/logging";
import { loadSkills, type Skill } from "./skills";
import { type SoundPlayer, silentSound } from "./sound";
import type { Tracer } from "./tracing";

export type { Logger };
export { jsonLogger, silentLogger };

export const VERDICT_DIR = ".conductor/verdicts";
export const APPROACH_STEP_KEY = "__approach";
export const APPROACH_FILE = ".conductor/approach.md";

import type { ConductorOptions } from "./service-options";

export { normalizeRuntimeType } from "./capabilities/events";
export { kindRole, nextEffort } from "./capabilities/models";
export type { AttachmentResult } from "./capabilities/sessions";
export { parseCompletion } from "./planner";
export type { ConductorOptions };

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
  readonly reauthOAuth?: (capture: (url: string) => void) => OAuthClient;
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
    this.config = options.config ?? DEFAULT_CONFIG;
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
    this.runs = {
      beginAttempt: (input) => beginStepAttempt(this.db, input),
      markRunning: (runId, now) => markRunRunning(this.db, runId, now),
      activeRunForSession: (sessionId) => getActiveRunForSession(this.db, sessionId),
      runningForWorkspace: (workspaceId) => countRunningRunsForWorkspace(this.db, workspaceId),
      finishFailed: (runId, retryable, payload, now) => finishRunFailed(this.db, runId, retryable, payload, now),
      finishUncertain: (runId, now) => finishRunUncertain(this.db, runId, now),
      finishCancelled: (runId, now) => finishRunCancelled(this.db, runId, now),
      selectRun: (runId) => getRun(this.db, runId),
      selectRuns: (status) => listRuns(this.db, status),
    };
    this.maintenance = new EngineMaintenance(this);
    this.sessionAuth = new SessionAuth(this);
    this.tickLoop = new TickLoop(this);
    this.eventStream = new EventStream(this);
    this.handlers = this.buildHandlers();
  }

  get now(): number {
    return this.clock.now();
  }

  private buildHandlers(): Record<string, (event: EventRow, now: number) => void> {
    return {
      turn_completed: (event, now) => {
        const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
        // A planning turn has no run row: its idempotency key is the request id.
        const requestId = typeof payload.idempotencyKey === "string" ? payload.idempotencyKey : null;
        const planning = requestId ? getPlanningRequest(this.db, requestId) : null;
        if (planning) {
          if (planning.status === "pending") planLifecycle.settlePlanningRequest(this, planning, payload, now);
          return;
        }
        const run = resolveRun(this.runs, payload);
        if (!run) return;
        finishRunSucceeded(this.db, run.id, payload, now);
        settleRunUsage(this, run.id, now);
        compactionLifecycle.checkCanaryOutcome(this, run, payload, now);
        this.metrics?.increment("runs_succeeded");
      },
      run_failed: (event, now) => {
        const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
        const run = resolveRun(this.runs, payload);
        if (!run) return;
        const retryable = payload.retryable !== false;
        finishRunFailed(this.db, run.id, retryable, payload, now);
        settleRunUsage(this, run.id, now);
        this.metrics?.increment("runs_failed");
      },
      permission_requested: (event, now) => {
        const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
        const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : null;
        if (!sessionId) return;
        this.requestApproval({
          sessionId,
          kind: "permission_reply",
          payload: {
            requestId: payload.requestId ?? payload.id ?? null,
            runtimeSessionId: payload.runtimeSessionId ?? null,
            request: requestFromPayload(payload),
          },
          channel: this.config.approvals.channels[0] ?? "cli",
          expiresAt: now + this.config.approvals.permissionExpiryMinutes * 60_000,
          now,
        });
      },
      question_asked: (event, now) => {
        const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
        const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : null;
        if (!sessionId) return;
        this.requestApproval({
          sessionId,
          kind: "step_approval",
          payload: { question: payload.question ?? payload.form ?? null },
          channel: this.config.approvals.channels[0] ?? "cli",
          expiresAt: now + this.config.approvals.planExpiryMinutes * 60_000,
          now,
        });
      },
      integration_task_created: (event, now) => {
        const payload = parseJson<{ task?: Record<string, unknown> }>(event.payload_json, {});
        const task = payload.task;
        if (!task) return;
        upsertTask(this.db, {
          source: String(task.source),
          sourceId: String(task.sourceId),
          title: String(task.title),
          body: (task.body as string | null) ?? null,
          url: (task.url as string | null) ?? null,
          priority: Number(task.priority ?? 0),
          dedupeKey: String(task.dedupeKey),
          now,
        });
      },
      lease_lost: (_event, now) => {
        for (const run of listRuns(this.db, "running")) {
          this.db
            .query("UPDATE runs SET status = 'uncertain', ended_at = NULL, updated_at = ? WHERE id = ?")
            .run(now, run.id);
        }
      },
      budget_exhausted: (event, now) => {
        const payload = parseJson<{ planId?: string }>(event.payload_json, {});
        if (payload.planId) pausePlan(this.db, payload.planId, now, "budget exhausted");
      },
      kill_switch: (event, now) => {
        const payload = parseJson<{ planId?: string }>(event.payload_json, {});
        if (payload.planId) cancelPlan(this.db, payload.planId, now, "kill switch");
      },
      session_started: () => {},
      session_idle: () => {},
      approval_decided: () => {},
      "runtime.unknown": () => {},
    };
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

  writePlanDocument(plan: PlanRow, current: StepRow, rootPath: string): string {
    return promptComposition.writePlanDocument(this, plan, current, rootPath);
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
  changedFiles(rootPath: string): string[] {
    return gitChangedFiles(rootPath);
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
  ensureDayBudget(workspaceId: string, now: number): ReturnType<typeof ensureBudget> {
    return runLifecycle.ensureDayBudget(this.db, this.config, now, workspaceId);
  }

  // ---------------------------------------------------------------- tick

  heartbeatOwnedLeases(): number {
    return leaseLifecycle.heartbeatOwnedLeases(this.db, this.ownerId, this.config.daemon.leaseTtlMs, this.now);
  }

  /** Sounds once per finished turn and once per terminal plan, based on what changed since the tick started. */

  /**
   * Flags chats that are close to their context limit so the next prompt
   * re-reads the plan document instead of trusting memory that is about to be
   * compacted away.
   */
  async checkContextPressure(): Promise<number> {
    return checkContextPressure(this);
  }

  /** The evidence the compaction decision is made from. */
  pressureSignals(session: SessionRow, usage: { tokens: number; limit?: number }, now: number): PressureSignals {
    return pressureSignals(this, session, usage, now);
  }

  async compactSession(session: SessionRow, now = this.now, reasons: string[] = []): Promise<boolean> {
    return compactSession(this, session, now, reasons);
  }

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

  activeRunForSession(sessionId: string): RunRow | null {
    return getActiveRunForSession(this.db, sessionId);
  }

  // ---------------------------------------------------------- integrations

  async pollIntegration(integration: Integration): Promise<number> {
    return eventLifecycle.pollIntegration(this, integration);
  }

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

  status(): Record<string, unknown> {
    return readModel.status(this);
  }

  listPlans(): PlanRow[] {
    return readModel.listPlans(this);
  }

  listTasks(): TaskRow[] {
    return readModel.listTasks(this);
  }

  getTask(id: string): TaskRow | null {
    return readModel.getTask(this, id);
  }

  remember(input: { workspaceId: string; planId?: string | null; kind: string; text: string; tags?: string[] }) {
    return readModel.remember(this, input);
  }

  recall(query: string, options: { workspaceId: string; limit?: number }) {
    return readModel.recall(this, query, options);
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

  /** Read-only views for the agent: recent runs, recent events, current metrics. */
  recentRuns(limit = 20): Record<string, unknown>[] {
    return readModel.recentRuns(this, limit);
  }

  recentEvents(limit = 20): Record<string, unknown>[] {
    return readModel.recentEvents(this, limit);
  }

  metricsSnapshot(): { counters: Record<string, number>; gauges: Record<string, number>; note?: string } {
    return readModel.metricsSnapshot(this);
  }

  /** Full-text search over events, plans and steps. */
  search(query: string, options: { kind?: string; limit?: number } = {}): SearchHit[] {
    return readModel.search(this, query, options);
  }

  updateTaskStatus(id: string, status: Parameters<typeof setTaskStatus>[2]): TaskRow {
    return readModel.updateTaskStatus(this, id, status);
  }
}

function missingRuntime(): unknown {
  return {
    id: "none",
    async listSessions() {
      return [];
    },
    async getSession() {
      throw new ConductorError("not_found", "no runtime configured");
    },
    async sendPrompt() {
      throw new ConductorError("internal", "no runtime configured");
    },
    async interrupt() {},
    async replyPermission() {},
    async *subscribeEvents() {},
    capabilities() {
      return { approvals: false, questions: false, mcp: false, worktrees: false, streaming: false };
    },
  };
}

export { mintPairingCode } from "./capabilities/sessions";
