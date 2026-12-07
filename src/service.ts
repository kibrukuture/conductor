import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as approvalFlow from "./capabilities/approvals";
import { expireApprovals, listApprovals } from "./capabilities/approvals";
import * as campaignLifecycle from "./capabilities/campaigns";
import * as compactionLifecycle from "./capabilities/compaction";
import { checkContextPressure, compactSession, type PressureSignals, pressureSignals } from "./capabilities/compaction";
import { type EventRow, getEvent, ingestEvent, markEventProcessed } from "./capabilities/events";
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
  reconcileOrphanedSteps,
  runFinalGates,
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
  reapStalledRuns,
  reapTimedOutRuns,
  reconcileStaleRuns,
  reconcileUncertain,
  recover,
  settleRunUsage,
  startStep,
} from "./capabilities/runs";
import type { RunPort } from "./capabilities/runs/application/port";
import { resolveRun } from "./capabilities/runs/application/resolve-run";
import * as sessionAttachment from "./capabilities/sessions";
import { rematerializeLostSessions } from "./capabilities/sessions";
import type { Classification } from "./classifier";
import {
  type ApprovalRow,
  audit,
  type CampaignRow,
  type CampaignStatus,
  cancelPlan,
  claimOutbox,
  completeOutbox,
  type ensureBudget,
  getIntegrationCursor,
  getPlan,
  getPlanningRequest,
  getPlanSteps,
  getSession,
  getTask,
  type getWorkspace,
  listPlans,
  listTasks,
  type MemoryRow,
  type PlanRow,
  pausePlan,
  type RunRow,
  recall,
  remember,
  retryOutbox,
  type SearchHit,
  type SessionMode,
  type SessionRow,
  type StepInput,
  type StepRow,
  searchIndex,
  setIntegrationCursor,
  setTaskStatus,
  type TaskRow,
  upsertTask,
} from "./domain";
import { ConnectionHealth } from "./health";
import type { Integration, NormalizedEvent } from "./integrations";
import type { Metrics } from "./metrics";
import type { Notifier } from "./notify";
import { OAuthClient } from "./oauth";
import { requestFromPayload, resolvePermission } from "./policy";
import { SessionPool } from "./pool";
import type { ComposedPrompt } from "./prompt";
import type { ModelTarget, RuntimeAdapter, RuntimeEvent } from "./runtime";
import { type ConductorConfig, DEFAULT_CONFIG } from "./shared/config";
import { type Clock, ConductorError, isNetworkError, parseJson, systemClock } from "./shared/core";
import type { Database } from "./shared/db";
import { tx } from "./shared/db";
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

export type { ConductorOptions };

export interface TickResult {
  events: number;
  outboxProcessed: number;
  approvals: number;
  reconciled: number;
  verified: number;
  dispatched: number;
}

export function normalizeRuntimeType(type: string): string {
  const t = type.toLowerCase();
  if (t.includes("permission") || t.includes("approval")) return "permission_requested";
  if (t.includes("question") || t.includes("form") || t.includes("elicitation")) return "question_asked";
  if (t.includes("idle")) return "session_idle";
  if (t.includes("error") || t.includes("failed") || t.includes("failure")) return "run_failed";
  if (t.includes("turn") || t.includes("message") || t.includes("completed") || t.includes("done"))
    return "turn_completed";
  if (t.includes("session") && (t.includes("start") || t.includes("creat") || t.includes("active")))
    return "session_started";
  if (t.includes("lease")) return "lease_lost";
  if (t.includes("kill") || t.includes("stop")) return "kill_switch";
  return "runtime.unknown";
}

export { kindRole, nextEffort } from "./capabilities/models";
export type { AttachmentResult } from "./capabilities/sessions";
export { parseCompletion } from "./planner";

function extractSessionId(payload: Record<string, unknown>): string | null {
  // Prefer the runtime's own id: stored events also carry the conductor session
  // id, and a replayed event must still resolve to its runtime session.
  const runtimeId = payload.runtimeSessionId ?? payload.runtimeSessionID;
  if (typeof runtimeId === "string") return runtimeId;
  const direct = payload.sessionId ?? payload.sessionID ?? payload.threadId;
  if (typeof direct === "string") return direct;
  const nested = payload.session as Record<string, unknown> | undefined;
  if (nested && typeof nested.id === "string") return nested.id;
  const properties = payload.properties as Record<string, unknown> | undefined;
  if (properties && typeof properties.sessionID === "string") return properties.sessionID;
  return null;
}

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
  private reauthOAuth?: (capture: (url: string) => void) => OAuthClient;
  private reauthMintCode?: () => { code: string; expiresAt: string };
  private handlers: Record<string, (event: EventRow, now: number) => void> = {};
  readonly runs: RunPort;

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
    const runtimeSessionId = extractSessionId(event.payload);
    if (!runtimeSessionId) return false;
    const session = this.db
      .query("SELECT * FROM sessions WHERE runtime = ? AND runtime_session_id = ?")
      .get(event.source, runtimeSessionId) as SessionRow | null;
    if (!session) return false;
    const type = normalizeRuntimeType(event.type);
    ingestEvent(this.db, {
      source: event.source,
      sourceEventId: event.sourceEventId,
      type,
      payload: { ...event.payload, sessionId: session.id, runtimeSessionId },
      receivedAt: event.receivedAt,
      sessionId: session.id,
      now,
    });
    return true;
  }

  ingestIntegrationEvent(event: NormalizedEvent, now = this.now): boolean {
    return ingestEvent(this.db, {
      source: event.source,
      sourceEventId: event.sourceEventId,
      type: event.type,
      payload: event.payload,
      receivedAt: event.receivedAt,
      now,
    }).inserted;
  }

  async processOutbox(limit = this.config.tuning.outboxBatch): Promise<number> {
    let processed = 0;
    for (let i = 0; i < limit; i++) {
      const now = this.now;
      const row = claimOutbox(this.db, { now, lockMs: 30_000 });
      if (!row) break;
      const payload = parseJson<{ eventId?: string; approvalId?: string; planId?: string; taskId?: string }>(
        row.payload_json,
        {},
      );
      if (row.topic === "integration.write_back" && payload.planId && payload.taskId) {
        try {
          await planLifecycle.deliverWriteBack(this, payload.planId, payload.taskId);
          completeOutbox(this.db, row.id, now);
          processed++;
        } catch (error) {
          const offline = isNetworkError(error);
          // A network outage is not a failed attempt: wait it out, never dead-letter.
          const backoff = offline
            ? this.config.retry.offlineMs
            : Math.min(this.config.retry.maxMs, this.config.retry.baseMs * 2 ** (row.attempts - 1));
          retryOutbox(this.db, {
            id: row.id,
            error: error instanceof Error ? error.message : String(error),
            availableAt: now + backoff,
            now,
            maxAttempts: offline ? Number.MAX_SAFE_INTEGER : this.config.retry.maxAttempts,
          });
        }
        continue;
      }
      if (payload.approvalId && !payload.eventId) {
        try {
          await this.notifyApproval(payload.approvalId);
          completeOutbox(this.db, row.id, now);
          processed++;
        } catch (error) {
          const offline = isNetworkError(error);
          // A network outage is not a failed attempt: wait it out, never dead-letter.
          const backoff = offline
            ? this.config.retry.offlineMs
            : Math.min(this.config.retry.maxMs, this.config.retry.baseMs * 2 ** (row.attempts - 1));
          retryOutbox(this.db, {
            id: row.id,
            error: error instanceof Error ? error.message : String(error),
            availableAt: now + backoff,
            now,
            maxAttempts: offline ? Number.MAX_SAFE_INTEGER : this.config.retry.maxAttempts,
          });
        }
        continue;
      }
      const event = payload.eventId ? getEvent(this.db, payload.eventId) : null;
      try {
        if (event && event.status !== "processed") {
          tx(this.db, () => {
            this.handlers[event.type]?.(event, now);
            markEventProcessed(this.db, event.id, now);
            completeOutbox(this.db, row.id, now);
          });
        } else {
          completeOutbox(this.db, row.id, now);
        }
        processed++;
      } catch (error) {
        const backoff = Math.min(60_000, 500 * 2 ** (row.attempts - 1));
        retryOutbox(this.db, {
          id: row.id,
          error: error instanceof Error ? error.message : String(error),
          availableAt: now + backoff,
          now,
          maxAttempts: 10,
        });
        this.logger.error("outbox handler failed", { outboxId: row.id, error: String(error) });
      }
    }
    return processed;
  }

  async pollRuntime(): Promise<RuntimeEvent[]> {
    return pollRuntime(this.db, this.runtime);
  }

  private streamAbort: AbortController | null = null;

  /**
   * Consume a push event stream when the runtime has one, so the daemon reacts
   * to turn events instead of polling for them. Poll-only runtimes fall back to
   * `tick()`. Reconnects with a one second backoff until stopped.
   */
  startEventStream(): void {
    if (this.streamAbort || !this.runtime.capabilities().streaming) return;
    const abort = new AbortController();
    this.streamAbort = abort;
    const cursorKey = `runtime:${this.runtime.id}`;
    void (async () => {
      while (!abort.signal.aborted) {
        try {
          // Resume where the last consumed event left off, across restarts.
          const cursor = getIntegrationCursor(this.db, cursorKey);
          for await (const event of this.runtime.subscribeEvents(cursor ?? undefined)) {
            if (abort.signal.aborted) break;
            this.ingestRuntimeEvent(event);
            await this.processOutbox(50);
            // The cursor marks consumption: an event we have seen is never
            // replayed, even if it could not be attributed to a session.
            setIntegrationCursor(this.db, cursorKey, event.sourceEventId, this.now);
          }
        } catch (error) {
          if (!abort.signal.aborted) {
            this.logger.warn("event stream error", { error: String(error) });
          }
        }
        if (abort.signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, this.config.limits.streamReconnectMs));
      }
    })();
  }

  stopEventStream(): void {
    this.streamAbort?.abort();
    this.streamAbort = null;
  }

  get streaming(): boolean {
    return this.streamAbort !== null;
  }

  /**
   * Resolve permission approvals by risk instead of by hand. In `safe` mode a
   * bounded, reversible action is approved automatically, an unfamiliar one is
   * left for a human, and a forbidden one is denied. This is what keeps the
   * operator out of the approve/deny loop for routine work.
   */
  async autoDecideApprovals(limit = 50): Promise<number> {
    const mode = this.config.policy.permissionMode;
    if (mode === "ask") return 0;
    const pending = listApprovals(this.db, "pending")
      .filter((approval) => approval.kind === "permission_reply")
      .slice(0, limit);
    let decided = 0;
    for (const approval of pending) {
      const payload = parseJson<Record<string, unknown>>(approval.payload_json, {});
      const request = requestFromPayload((payload.request as Record<string, unknown> | undefined) ?? payload);
      const verdict = resolvePermission(request, mode);
      if (verdict.action === "approve" || verdict.action === "deny") {
        try {
          await this.decide(approval.id, verdict.action === "approve" ? "approved" : "denied", "policy", verdict.rule);
          decided++;
        } catch (error) {
          this.logger.warn("policy decision failed", { approvalId: approval.id, error: String(error) });
        }
      }
    }
    return decided;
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
    try {
      const result = Bun.spawnSync(["git", "-C", rootPath, "status", "--porcelain"]);
      if (result.exitCode !== 0) return [];
      return result.stdout
        .toString()
        .split("\n")
        .map((line) => line.slice(3).trim())
        .filter(Boolean);
    } catch {
      return [];
    }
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

  /**
   * Probes each runtime at most every healthIntervalMs. Audits only the
   * transitions (lost, reconnected), backs off exponentially, and hands a
   * persistently failing runtime to the reauth worker.
   */
  async probeRuntimeHealth(now = this.now): Promise<number> {
    let probed = 0;
    for (const [name, adapter] of Object.entries(this.runtimes)) {
      if (!this.health.canProbe(name, now)) continue;
      probed++;
      try {
        await adapter.listSessions({ id: "health", rootPath: this.workspaceRoot });
        const { recovered } = this.health.recordSuccess(name);
        if (recovered) audit(this.db, now, "system", "session.reconnected", "runtime", name);
      } catch (error) {
        const { lost, failures, backoffMs } = this.health.recordFailure(name, now);
        if (lost) {
          audit(this.db, now, "system", "session.connection_lost", "runtime", name, undefined, {
            error: String(error).slice(0, 200),
            backoffMs,
          });
        }
        if (failures >= 3) {
          const session = this.db
            .query("SELECT id FROM sessions WHERE attached_at IS NOT NULL AND detached_at IS NULL LIMIT 1")
            .get() as { id: string } | null;
          if (session) void this.autoReauthorize(session.id);
        }
      }
    }
    return probed;
  }

  async tick(): Promise<TickResult> {
    const now = this.now;
    this.pruneHistory(now);
    if (now - this.lastConsolidateAt >= this.config.tuning.consolidateIntervalMs) {
      this.lastConsolidateAt = now;
      this.consolidateMemories(now);
    }
    this.recordPlanOutcomes(now);
    this.heartbeatOwnedLeases();
    await this.checkContextPressure();
    expireApprovals(this.db, now);
    const events = await this.pollRuntime();
    let ingested = 0;
    for (const event of events) if (this.ingestRuntimeEvent(event, now)) ingested++;
    await this.probeRuntimeHealth(now);
    const outboxProcessed = await this.processOutbox(this.config.tuning.outboxBatch);
    await this.planNewTasks();
    await this.advanceCampaigns();
    const reconciled =
      this.advanceDelegations(now) +
      (await this.reconcileStaleRuns()) +
      (await this.reapStalledRuns()) +
      (await this.reapTimedOutRuns()) +
      (await this.reconcileUncertain()) +
      this.reconcileOrphanedSteps();
    // Session rematerialization used to run only at startup. Tick it too, at a
    // bounded cadence, so a thread that dies mid-run is repaired while running.
    if (now - this.lastReconcileAt >= Math.min(60_000, this.config.tuning.uncertainReconcileMs)) {
      this.lastReconcileAt = now;
      await this.rematerializeLostSessions();
    }
    const approvals = await this.autoDecideApprovals();
    await this.runFinalGates();
    await this.escalateBlockedSteps();
    const verified = await this.verifyPendingSteps(this.config.tuning.verifyBatch);
    const dispatched = await this.dispatchReadySteps(this.config.tuning.dispatchBatch);
    this.enqueueWriteBacks(now);
    runLifecycle.playSounds(this, now);
    return { events: ingested, outboxProcessed, approvals, reconciled, verified, dispatched };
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
    const cursor = getIntegrationCursor(this.db, integration.id);
    const events = await integration.fetchEvents(cursor);
    let newest = cursor;
    for (const event of events) {
      this.ingestIntegrationEvent(event);
      const raw = event.payload.raw as Record<string, unknown>;
      const candidate = raw.updatedAt ?? raw.lastSeen ?? raw.ts ?? raw.last_edited_time ?? raw.updated_at ?? null;
      if (candidate !== null && (newest === null || String(candidate) > newest)) newest = String(candidate);
    }
    if (newest && newest !== cursor) {
      await integration.ack(newest);
      setIntegrationCursor(this.db, integration.id, newest, this.now);
    }
    return events.length;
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
    const counts = this.db
      .query(
        `SELECT
           (SELECT COUNT(*) FROM plans WHERE status = 'active') AS active_plans,
           (SELECT COUNT(*) FROM steps WHERE status = 'ready') AS ready_steps,
           (SELECT COUNT(*) FROM steps WHERE status = 'running') AS running_steps,
           (SELECT COUNT(*) FROM steps WHERE status = 'blocked') AS blocked_steps,
           (SELECT COUNT(*) FROM runs WHERE status = 'uncertain') AS uncertain_runs,
           (SELECT COUNT(*) FROM approvals WHERE status = 'pending') AS pending_approvals,
           (SELECT COUNT(*) FROM outbox WHERE status = 'pending') AS outbox_pending`,
      )
      .get() as Record<string, number>;
    return {
      daemon: this.ownerId,
      workspaceRoot: this.workspaceRoot,
      killed: this.isKilled(),
      ...counts,
    };
  }

  listPlans(): PlanRow[] {
    return listPlans(this.db);
  }

  listTasks(): TaskRow[] {
    return listTasks(this.db);
  }

  getTask(id: string): TaskRow | null {
    return getTask(this.db, id);
  }

  remember(input: { workspaceId: string; planId?: string | null; kind: string; text: string; tags?: string[] }) {
    return remember(this.db, { ...input, now: this.now });
  }

  recall(query: string, options: { workspaceId: string; limit?: number }) {
    return recall(this.db, query, options);
  }

  /**
   * One memory per finished plan, so a later plan can recall what happened.
   * Idempotent: a plan that already has an outcome memory is skipped.
   */
  recordPlanOutcomes(now = this.now): number {
    const plans = this.db
      .query(
        `SELECT p.* FROM plans p
         WHERE p.status IN ('done','blocked')
           AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.plan_id = p.id AND m.kind = 'plan_outcome')`,
      )
      .all() as PlanRow[];
    let recorded = 0;
    for (const plan of plans) {
      const session = getSession(this.db, plan.session_id);
      if (!session) continue;
      const steps = getPlanSteps(this.db, plan.id);
      remember(this.db, {
        workspaceId: session.workspace_id,
        planId: plan.id,
        kind: "plan_outcome",
        text: `Plan "${plan.title}" ended ${plan.status}. Goal: ${plan.goal}. Steps: ${steps
          .map((s) => `${s.key}:${s.status}`)
          .join(", ")}`,
        tags: [plan.status],
        now,
      });
      recorded++;
    }
    return recorded;
  }

  private lastPruneAt = 0;
  private lastConsolidateAt = 0;
  private lastReconcileAt = 0;
  private lastOptimizeAt = 0;

  /** `PRAGMA optimize` once a day keeps the planner statistics fresh. */
  optimizeDatabase(now = this.now): boolean {
    if (now - this.lastOptimizeAt < this.config.tuning.optimizeIntervalMs) return false;
    this.lastOptimizeAt = now;
    this.db.exec("PRAGMA optimize;");
    return true;
  }

  /**
   * Keeps the memory store healthy: one copy per normalized text, no stale
   * unlinked memories, and a bounded number per workspace. A memory whose plan
   * still exists is never deleted.
   */
  consolidateMemories(now = this.now): { duplicates: number; stale: number; overflow: number } {
    const counts = { duplicates: 0, stale: 0, overflow: 0 };
    const rows = this.db.query("SELECT * FROM memories ORDER BY created_at DESC, rowid DESC").all() as MemoryRow[];
    const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
    const seen = new Set<string>();
    const perWorkspace = new Map<string, number>();
    const remove = (id: string) => this.db.query("DELETE FROM memories WHERE id = ?").run(id);
    for (const row of rows) {
      if (row.plan_id && getPlan(this.db, row.plan_id)) {
        perWorkspace.set(row.workspace_id, (perWorkspace.get(row.workspace_id) ?? 0) + 1);
        continue;
      }
      const key = `${row.workspace_id}:${normalize(row.text)}`;
      if (seen.has(key)) {
        remove(row.id);
        counts.duplicates++;
        continue;
      }
      seen.add(key);
      const days = this.config.memory.consolidateDays;
      if (days > 0 && row.created_at < now - days * 86_400_000) {
        remove(row.id);
        counts.stale++;
        continue;
      }
      const count = (perWorkspace.get(row.workspace_id) ?? 0) + 1;
      perWorkspace.set(row.workspace_id, count);
      if (count > this.config.memory.maxPerWorkspace) {
        remove(row.id);
        counts.overflow++;
      }
    }
    if (counts.duplicates + counts.stale + counts.overflow > 0) {
      audit(this.db, now, "system", "memory.consolidated", "workspace", "*", undefined, counts);
    }
    return counts;
  }

  /**
   * Deletes only what is safely old: processed events and audit rows past their
   * windows. Pending events are never touched. Throttled to once an hour.
   */
  pruneHistory(now = this.now): { events: number; audit: number; outbox: number } {
    if (now - this.lastPruneAt < this.config.tuning.pruneIntervalMs) return { events: 0, audit: 0, outbox: 0 };
    this.lastPruneAt = now;
    const { eventsDays, auditDays, outboxDays } = this.config.retention;
    let events = 0;
    let auditRows = 0;
    let outbox = 0;
    if (eventsDays > 0) {
      const cutoff = now - eventsDays * 86_400_000;
      events = this.db.query("DELETE FROM events WHERE status = 'processed' AND received_at < ?").run(cutoff).changes;
      // Pruned events must not leave searchable ghosts behind.
      if (events > 0) {
        this.db
          .query("DELETE FROM search_index WHERE kind = 'event' AND entity_id NOT IN (SELECT id FROM events)")
          .run();
      }
    }
    if (auditDays > 0) {
      const cutoff = now - auditDays * 86_400_000;
      auditRows = this.db.query("DELETE FROM audit_log WHERE at < ?").run(cutoff).changes;
    }
    if (outboxDays > 0) {
      const cutoff = now - outboxDays * 86_400_000;
      // Only dead letters: pending and processing work is never dropped.
      outbox = this.db.query("DELETE FROM outbox WHERE status = 'failed' AND updated_at < ?").run(cutoff).changes;
    }
    if (events + auditRows + outbox > 0) {
      audit(this.db, now, "system", "retention.pruned", "workspace", this.workspaceRoot, undefined, {
        events,
        audit: auditRows,
        outbox,
      });
    }
    return { events, audit: auditRows, outbox };
  }

  /**
   * What compaction has actually done over a window, and whether the policy
   * should get more or less eager. It recommends; it never changes thresholds.
   */
  compactionStats(
    days = 7,
    now = this.now,
  ): {
    windowDays: number;
    compactions: number;
    canaryPassed: number;
    canaryFailed: number;
    averageTokenReduction: number;
    averageRunMs: number | null;
    averageBaselineMs: number | null;
    improved: number;
    worsened: number;
    recommendation: "lower-threshold" | "raise-threshold" | "keep";
    reason: string;
  } {
    const since = now - days * 86_400_000;
    const rows = this.db
      .query(
        "SELECT action, after_json FROM audit_log WHERE at >= ? AND action IN ('session.compacted','session.canary_passed','session.canary_failed','session.compaction_outcome')",
      )
      .all(since) as { action: string; after_json: string | null }[];
    let compactions = 0;
    let canaryPassed = 0;
    let canaryFailed = 0;
    let reductionSum = 0;
    let runSum = 0;
    let runCount = 0;
    let baselineSum = 0;
    let baselineCount = 0;
    let improved = 0;
    let worsened = 0;
    for (const row of rows) {
      const payload = parseJson<Record<string, unknown>>(row.after_json, {});
      if (row.action === "session.compacted") {
        compactions++;
        const before = Number(payload.tokensBefore ?? 0);
        const after = Number(payload.tokensAfter ?? 0);
        if (before > 0) reductionSum += 1 - after / before;
      } else if (row.action === "session.canary_passed") {
        canaryPassed++;
      } else if (row.action === "session.canary_failed") {
        canaryFailed++;
      } else {
        if (typeof payload.runDurationMs === "number") {
          runSum += payload.runDurationMs;
          runCount++;
        }
        if (typeof payload.baselineAvgMs === "number") {
          baselineSum += payload.baselineAvgMs;
          baselineCount++;
        }
        if (payload.improved === true) improved++;
        if (payload.improved === false) worsened++;
      }
    }
    const averageTokenReduction = compactions > 0 ? reductionSum / compactions : 0;
    const averageRunMs = runCount > 0 ? runSum / runCount : null;
    const averageBaselineMs = baselineCount > 0 ? baselineSum / baselineCount : null;
    let recommendation: "lower-threshold" | "raise-threshold" | "keep" = "keep";
    let reason = "not enough evidence yet";
    if (canaryFailed > 0) {
      recommendation = "raise-threshold";
      reason = `${canaryFailed} canary failure(s): the context was not good enough after compacting`;
    } else if (compactions >= 5 && canaryPassed > 0 && improved > worsened && averageTokenReduction >= 0.4) {
      recommendation = "lower-threshold";
      reason = `compaction is helping (${improved} improved vs ${worsened} worsened, ${(averageTokenReduction * 100).toFixed(0)}% average reduction)`;
    } else if (compactions >= 5 && worsened > improved) {
      recommendation = "raise-threshold";
      reason = `${worsened} worsened vs ${improved} improved: it is compacting too eagerly`;
    } else if (compactions > 0) {
      reason = `${compactions} compaction(s), ${canaryPassed} canary pass(es), no clear signal`;
    }
    return {
      windowDays: days,
      compactions,
      canaryPassed,
      canaryFailed,
      averageTokenReduction,
      averageRunMs,
      averageBaselineMs,
      improved,
      worsened,
      recommendation,
      reason,
    };
  }

  private pendingLogin: { url: string; code: string; expiresAt: string; done: Promise<void> } | null = null;

  /**
   * Reconnects without a human command: starts the consent flow, waits for it,
   * then releases the steps that were blocked only because of the credential.
   */
  async autoReauthorize(sessionId: string): Promise<boolean> {
    const mcpUrl = this.config.runtime.t3code?.mcpUrl;
    if (!mcpUrl || this.pendingLogin) return false;
    try {
      await this.startT3Login({
        mcpUrl,
        oauth: this.reauthOAuth,
        mintCode: this.reauthMintCode,
        timeoutMs: 15_000,
        onSuccess: () => {
          const released = this.clearReauthBlocks(sessionId, this.now);
          this.logger.info("reauthorized", { sessionId, releasedPlans: released });
        },
      });
    } catch (error) {
      this.logger.warn("automatic reauthorization could not start", { error: String(error) });
      return false;
    }
    // Wait for the callback, but no longer than the configured budget: on a
    // timeout the approval stays pending and the login keeps running.
    const login = this.pendingLogin as { done: Promise<void> } | null;
    if (!login) return false;
    const timeout = new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), this.config.auth.reauthTimeoutMs),
    );
    const outcome = await Promise.race([login.done.then(() => "done" as const), timeout]);
    return outcome === "done";
  }

  /** After a successful reauth, blocked steps get a fresh attempt and their plans come back. */
  clearReauthBlocks(sessionId: string, now = this.now): number {
    const plans = this.db.query("SELECT id FROM plans WHERE session_id = ? AND status = 'blocked'").all(sessionId) as {
      id: string;
    }[];
    for (const plan of plans) {
      this.db
        .query(
          `UPDATE steps SET status = 'ready',
             max_attempts = CASE WHEN attempt_count >= max_attempts THEN attempt_count + 1 ELSE max_attempts END,
             updated_at = ?
           WHERE plan_id = ? AND status = 'blocked'`,
        )
        .run(now, plan.id);
      this.db
        .query("UPDATE plans SET status = 'active', updated_at = ? WHERE id = ? AND status = 'blocked'")
        .run(now, plan.id);
      audit(this.db, now, "system", "plan.recovered_after_reauth", "plan", plan.id);
    }
    return plans.length;
  }

  /**
   * Starts a T3 consent flow and returns the link plus a sign-in code, so a
   * human can connect by hand from the chat. Only one login runs at a time.
   */
  async startT3Login(input: {
    mcpUrl: string;
    /** Test seam: builds the client with the URL capture callback. */
    oauth?: (capture: (url: string) => void) => OAuthClient;
    mintCode?: () => { code: string; expiresAt: string };
    timeoutMs?: number;
    /** Runs once the credential is stored, before the pending login clears. */
    onSuccess?: () => void;
  }): Promise<{ url: string; code: string; expiresAt: string; alreadyRunning: boolean }> {
    if (this.pendingLogin) return { ...this.pendingLogin, alreadyRunning: true };
    let _capturedUrl: string | null = null;
    let capture: (url: string) => void = () => {};
    const urlPromise = new Promise<string>((resolve) => {
      capture = (url) => {
        _capturedUrl = url;
        resolve(url);
      };
    });
    const oauth = input.oauth
      ? input.oauth(capture)
      : new OAuthClient(input.mcpUrl, {
          callbackTimeoutMs: this.config.auth.reauthTimeoutMs,
          openUrl: (url) => {
            capture(url);
            Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
          },
        });
    const done = oauth
      .login()
      .then(() => {
        audit(this.db, this.now, "system", "session.reauthorized", "session", this.ownerId);
        input.onSuccess?.();
      })
      .catch((error) => {
        audit(this.db, this.now, "system", "session.reauthorization_failed", "session", this.ownerId, undefined, {
          error: String(error).slice(0, 300),
        });
      })
      .finally(() => {
        this.pendingLogin = null;
      });
    const url = await Promise.race([
      urlPromise,
      // If the login ends (or fails) before it ever surfaced a URL, fail fast.
      done.then(() => {
        throw new ConductorError("internal", "the login ended before it produced a URL");
      }),
      new Promise<string>((_, reject) =>
        setTimeout(
          () => reject(new ConductorError("internal", "the login did not produce a URL")),
          input.timeoutMs ?? 10_000,
        ),
      ),
    ]);
    const minted = input.mintCode ? input.mintCode() : mintPairingCode();
    this.pendingLogin = { url, code: minted.code, expiresAt: minted.expiresAt, done };
    return { url, code: minted.code, expiresAt: minted.expiresAt, alreadyRunning: false };
  }

  /** Read-only views for the agent: recent runs, recent events, current metrics. */
  recentRuns(limit = 20): Record<string, unknown>[] {
    const capped = Math.min(Math.max(1, Math.floor(limit)), 100);
    return this.db
      .query(
        `SELECT r.id, r.status, r.attempt, r.started_at AS startedAt, r.ended_at AS endedAt,
           s.key AS stepKey, s.title AS stepTitle, p.id AS planId, p.title AS planTitle
         FROM runs r JOIN steps s ON s.id = r.step_id JOIN plans p ON p.id = s.plan_id
         ORDER BY r.rowid DESC LIMIT ?`,
      )
      .all(capped) as Record<string, unknown>[];
  }

  recentEvents(limit = 20): Record<string, unknown>[] {
    const capped = Math.min(Math.max(1, Math.floor(limit)), 100);
    return this.db
      .query(
        `SELECT id, source, type, status, received_at AS receivedAt, processed_at AS processedAt, last_error AS lastError
         FROM events ORDER BY rowid DESC LIMIT ?`,
      )
      .all(capped) as Record<string, unknown>[];
  }

  metricsSnapshot(): { counters: Record<string, number>; gauges: Record<string, number>; note?: string } {
    if (!this.metrics) return { counters: {}, gauges: {}, note: "metrics are not configured" };
    return this.metrics.snapshot();
  }

  /** Full-text search over events, plans and steps. */
  search(query: string, options: { kind?: string; limit?: number } = {}): SearchHit[] {
    return searchIndex(this.db, query, options);
  }

  updateTaskStatus(id: string, status: Parameters<typeof setTaskStatus>[2]): TaskRow {
    return setTaskStatus(this.db, id, status, this.now);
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

/** A one-time T3 sign-in code, minted by the local CLI when it exists. */
export function mintPairingCode(): { code: string; expiresAt: string } {
  try {
    const result = Bun.spawnSync(
      [
        "t3",
        "auth",
        "pairing",
        "create",
        "--ttl",
        "30m",
        "--label",
        "conductor-login",
        "--json",
        "--log-level",
        "none",
      ],
      { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
    );
    if (result.exitCode !== 0) return { code: "", expiresAt: "" };
    const parsed = JSON.parse(result.stdout.toString()) as { credential?: string; expiresAt?: string };
    return { code: parsed.credential ?? "", expiresAt: parsed.expiresAt ?? "" };
  } catch {
    return { code: "", expiresAt: "" };
  }
}
