import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { lintAcceptance } from "./acceptance";
import {
  consumeApprovalToken as consumeApprovalTokenRow,
  createApproval,
  decideApproval,
  expireApprovals,
  getApproval,
  listApprovals,
} from "./capabilities/approvals";
import {
  buildCheckpoint,
  checkCanary,
  checkContextPressure,
  compactSession,
  type PressureSignals,
  pressureSignals,
  renderCheckpoint,
} from "./capabilities/compaction";
import { type EventRow, getEvent, ingestEvent, markEventProcessed } from "./capabilities/events";
import { acquireLease, getActiveLease, heartbeatLease, releaseLease } from "./capabilities/leases";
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
  resolveModel,
  SqliteModelHealth,
  setModels,
  setRoleModels,
  switchSessionModel,
  validateModel,
} from "./capabilities/models";
import {
  advanceDelegations,
  reconcileOrphanedSteps,
  runFinalGates,
  verifyPendingSteps,
  verifyStep,
} from "./capabilities/plans";
import {
  beginStepAttempt,
  countRunningRunsForWorkspace,
  dispatchReadySteps,
  finishRunCancelled,
  finishRunFailed,
  finishRunSucceeded,
  finishRunUncertain,
  getActiveRunForSession,
  getLatestRunForStep,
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
import { rematerializeLostSessions } from "./capabilities/sessions";
import { type Classification, classify } from "./classifier";
import {
  type ApprovalRow,
  activatePlan,
  audit,
  type CampaignRow,
  type CampaignStatus,
  cancelPlan,
  claimOutbox,
  completeOutbox,
  createCampaign,
  createPlanningRequest,
  createPlan as createPlanRow,
  enqueueOutbox,
  ensureBudget,
  getCampaign,
  getIntegrationCursor,
  getPlan,
  getPlanningRequest,
  getPlanSteps,
  getSession,
  getTask,
  getWorkspace,
  indexFor,
  listCampaigns,
  listPlans,
  listTasks,
  type MemoryRow,
  markSessionAttached,
  markSessionDetached,
  type PlanningRequestRow,
  type PlanRow,
  pausePlan,
  type RunRow,
  recall,
  recordClassification,
  refreshReadySteps,
  remember,
  resumePlan,
  retryOutbox,
  type SearchHit,
  type SessionMode,
  type SessionRow,
  type StepInput,
  type StepRow,
  searchIndex,
  setIntegrationCursor,
  setSessionMode,
  setTaskStatus,
  submitPlan as submitPlanRow,
  type TaskRow,
  unblockStep as unblockStepRow,
  updateCampaign,
  updatePlanningRequest,
  upsertSession,
  upsertTask,
  validatePlanSteps,
} from "./domain";
import { ConnectionHealth } from "./health";
import type { Integration, NormalizedEvent } from "./integrations";
import type { Metrics } from "./metrics";
import type { Notifier } from "./notify";
import { OAuthClient } from "./oauth";
import { createDraftPlan, extractFencedJson, parsePlanProposal, validateProposal } from "./planner";
import { requestFromPayload, resolvePermission } from "./policy";
import { SessionPool } from "./pool";
import { type ComposedPrompt, composePrompt, estimateTokens } from "./prompt";
import type { ModelTarget, RuntimeAdapter, RuntimeEvent } from "./runtime";
import { type ConductorConfig, DEFAULT_CONFIG } from "./shared/config";
import {
  type Clock,
  ConductorError,
  hashString,
  isNetworkError,
  parseJson,
  systemClock,
  toJson,
  ulid,
} from "./shared/core";
import type { Database } from "./shared/db";
import { tx } from "./shared/db";
import { resolveInside } from "./shared/fs";
import { jsonLogger, type Logger, silentLogger } from "./shared/logging";
import { loadSkills, renderSkills, type Skill, selectSkills } from "./skills";
import { type SoundPlayer, silentSound } from "./sound";
import type { Tracer } from "./tracing";
import { type AcceptanceCriterion, acceptanceToCommand, type JudgeContext } from "./verify";

export type { Logger };
export { jsonLogger, silentLogger };

export const VERDICT_DIR = ".conductor/verdicts";
export const APPROACH_STEP_KEY = "__approach";
export const APPROACH_FILE = ".conductor/approach.md";

export interface ConductorOptions {
  db: Database;
  clock?: Clock;
  config?: ConductorConfig;
  runtime?: RuntimeAdapter;
  /** Additional adapters a step can name, keyed by runtime id. */
  runtimes?: Record<string, RuntimeAdapter>;
  integrations?: Integration[];
  ownerId?: string;
  workspaceRoot?: string;
  judge?: (rubric: string, context: JudgeContext) => Promise<{ passed: boolean; reason: string }>;
  logger?: Logger;
  notifiers?: Notifier[];
  metrics?: Metrics;
  sound?: SoundPlayer;
  tracer?: Tracer;
  /** Test seams for the automatic reauthorization. */
  reauthOAuth?: (capture: (url: string) => void) => OAuthClient;
  reauthMintCode?: () => { code: string; expiresAt: string };
  /** The conductor.json this process owns, so model changes can be persisted. */
  configPath?: string;
  /** The live model catalog, used to validate changes before they are written. */
  modelCatalog?: ModelCatalogSource;
}

export interface TickResult {
  events: number;
  outboxProcessed: number;
  approvals: number;
  reconciled: number;
  verified: number;
  dispatched: number;
}

export interface AttachmentResult {
  classification: Classification;
  approval?: ApprovalRow;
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

export function parseCompletion(text: string): { reason: string } | null {
  const fenced = extractFencedJson(text ?? "");
  if (!fenced) return null;
  try {
    const parsed = JSON.parse(fenced);
    if (parsed && parsed.complete === true) return { reason: String(parsed.reason ?? "goal complete") };
  } catch {
    return null;
  }
  return null;
}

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
  private notifiers: Notifier[];
  private skills: Skill[];
  readonly pool: SessionPool;
  readonly health: ConnectionHealth;
  readonly metrics?: Metrics;
  private sound: SoundPlayer;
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
          if (planning.status === "pending") this.settlePlanningRequest(planning, payload, now);
          return;
        }
        const run = this.resolveRun(payload);
        if (!run) return;
        finishRunSucceeded(this.db, run.id, payload, now);
        settleRunUsage(this, run.id, now);
        this.checkCanaryOutcome(run, payload, now);
        this.metrics?.increment("runs_succeeded");
      },
      run_failed: (event, now) => {
        const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
        const run = this.resolveRun(payload);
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

  /**
   * Asks the agent in an attached session to turn a goal into a plan. The reply
   * comes back as a normal turn event and is settled by the event handler, so a
   * restart never loses the request.
   */
  async proposePlan(input: {
    sessionId: string;
    goal: string;
    taskId?: string | null;
    campaignId?: string | null;
    author?: string;
  }): Promise<{ requestId: string; promptHash: string }> {
    const session = getSession(this.db, input.sessionId);
    if (!session) throw new ConductorError("not_found", `session ${input.sessionId}`);
    if (!session.attached_at || session.detached_at) {
      throw new ConductorError("policy_denied", "session is not attached; accept the plan approval first");
    }
    const now = this.now;
    const requestId = ulid();
    createPlanningRequest(this.db, {
      id: requestId,
      sessionId: session.id,
      taskId: input.taskId,
      campaignId: input.campaignId,
      goal: input.goal,
      now,
    });
    const composed = composePrompt(
      {
        goal: input.goal,
        step: {
          key: "__planning",
          title: "Draft a plan",
          description:
            "Turn the goal into a small DAG of steps. Every step needs acceptance criteria (prefer a command that really runs) and the steps must be acyclic. Do not start the work yet.",
        },
        acceptance: [],
        constraints: [
          "Reply with exactly one fenced json block and nothing else that matters.",
          'Shape: {"title": string, "goal": string, "steps": [{"key": string, "title": string, "description": string, "acceptance": [{"kind": "command", "command": string}], "dependsOn": string[]}]}',
        ],
        context: {},
        notDo: ["Do not edit files in this turn."],
        verification: {
          command: "(no command: your reply is the plan)",
          expected: "one fenced json block matching the shape",
        },
      },
      {
        tokenBudget: this.config.prompt.tokenBudget,
        secrets: [this.config.runtime.token].filter((s): s is string => !!s),
        // The planning goal must be visible: a delta prompt omits the Goal section.
        delta: false,
      },
    );
    try {
      await this.runtime.sendPrompt(session.runtime_session_id, composed.text, {
        idempotencyKey: requestId,
        metadata: { planningRequestId: requestId, title: "Plan: draft" },
      });
    } catch (error) {
      // A request whose prompt never went out must not block the campaign.
      updatePlanningRequest(
        this.db,
        requestId,
        { status: "failed", error: error instanceof Error ? error.message : String(error) },
        now,
      );
      throw error;
    }
    return { requestId, promptHash: hashString(composed.text) };
  }

  /**
   * Turns new tasks into planning requests. The plan is drafted by the agent in
   * the first attached session; the unique index on task_id makes a second
   * request for the same task impossible.
   */
  async planNewTasks(limit = 10): Promise<number> {
    if (!this.config.policy.autoPlanFromTasks) return 0;
    const session = this.db
      .query("SELECT * FROM sessions WHERE attached_at IS NOT NULL AND detached_at IS NULL ORDER BY created_at LIMIT 1")
      .get() as SessionRow | null;
    if (!session) return 0;
    const tasks = this.db
      .query(
        `SELECT t.* FROM tasks t
         WHERE t.status = 'new'
           AND NOT EXISTS (SELECT 1 FROM planning_requests p WHERE p.task_id = t.id)
         ORDER BY t.priority DESC, t.created_at LIMIT ?`,
      )
      .all(limit) as TaskRow[];
    let started = 0;
    for (const task of tasks) {
      try {
        await this.proposePlan({
          sessionId: session.id,
          taskId: task.id,
          goal: [task.title, task.body ?? "", task.url ? `Source: ${task.url}` : ""].filter(Boolean).join("\n\n"),
        });
        started++;
      } catch (error) {
        this.logger.warn("could not plan task", { taskId: task.id, error: String(error) });
      }
    }
    return started;
  }

  /** Applies the agent's planning reply: a validated draft, or a recorded failure. */
  private settlePlanningRequest(request: PlanningRequestRow, payload: Record<string, unknown>, now: number): void {
    const summary = typeof payload.summary === "string" ? payload.summary : "";
    const campaign = request.campaign_id ? getCampaign(this.db, request.campaign_id) : null;

    // A campaign ends when the agent says the goal is complete.
    if (campaign && parseCompletion(summary)) {
      const completion = parseCompletion(summary)!;
      updatePlanningRequest(this.db, request.id, { status: "cancelled", error: completion.reason }, now);
      updateCampaign(this.db, campaign.id, { status: "done", stopReason: completion.reason }, now);
      audit(this.db, now, "system", "campaign.completed", "campaign", campaign.id, undefined, completion);
      return;
    }

    try {
      const proposal = parsePlanProposal(summary);
      validateProposal(proposal);
      const plan = createDraftPlan(this, request.session_id, proposal);
      updatePlanningRequest(this.db, request.id, { status: "draft_created", planId: plan.id }, now);
      if (campaign) {
        this.db.query("UPDATE plans SET campaign_id = ?, updated_at = ? WHERE id = ?").run(campaign.id, now, plan.id);
        updateCampaign(this.db, campaign.id, { planCount: campaign.plan_count + 1, lastPlanId: plan.id }, now);
        if (this.config.policy.autoAcceptPlans) {
          const submitted = this.submitPlan(plan.id);
          if (submitted.approval) {
            this.decide(submitted.approval.id, "approved", "campaign").catch(() => {});
          }
        }
      }
      if (request.task_id) {
        setTaskStatus(this.db, request.task_id, "planned", now, plan.id);
        enqueueOutbox(this.db, {
          topic: "task.planned",
          payload: { taskId: request.task_id, planId: plan.id, requestId: request.id },
          dedupeKey: `task.planned:${request.task_id}`,
          now,
        });
      }
      audit(this.db, now, "system", "planning.draft_created", "planning_request", request.id, undefined, {
        planId: plan.id,
        campaignId: campaign?.id,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Keep enough of the reply to tell "empty summary" from "unparseable plan".
      const hint = summary
        ? ` (reply ${summary.length} chars, starts: ${summary.slice(0, 160).replace(/\s+/g, " ")})`
        : " (empty reply)";
      updatePlanningRequest(this.db, request.id, { status: "failed", error: `${message}${hint}` }, now);
      audit(this.db, now, "system", "planning.failed", "planning_request", request.id, undefined, {
        error: message,
        replyChars: summary.length,
      });
    }
  }

  startCampaign(input: {
    workspaceId: string;
    sessionId: string;
    goal: string;
    maxPlans?: number;
    durationMs?: number;
  }): CampaignRow {
    const now = this.now;
    const campaign = createCampaign(this.db, {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      goal: input.goal,
      maxPlans: input.maxPlans ?? 12,
      deadlineAt: input.durationMs ? now + input.durationMs : null,
      now,
    });
    audit(this.db, now, "system", "campaign.started", "campaign", campaign.id, undefined, {
      goal: input.goal,
      maxPlans: campaign.max_plans,
      deadlineAt: campaign.deadline_at,
    });
    return campaign;
  }

  /**
   * The loop that outlives one plan: when a campaign's last plan is finished it
   * plans the next batch from what is done, until the goal is met, the deadline
   * passes, or the plan budget is spent.
   */
  async advanceCampaigns(): Promise<number> {
    const now = this.now;
    let advanced = 0;
    for (const campaign of listCampaigns(this.db, "active")) {
      if (campaign.deadline_at !== null && now >= campaign.deadline_at) {
        updateCampaign(this.db, campaign.id, { status: "exhausted", stopReason: "deadline reached" }, now);
        continue;
      }
      if (campaign.plan_count >= campaign.max_plans) {
        updateCampaign(this.db, campaign.id, { status: "exhausted", stopReason: "plan budget spent" }, now);
        continue;
      }
      const pending = this.db
        .query("SELECT id FROM planning_requests WHERE campaign_id = ? AND status = 'pending' LIMIT 1")
        .get(campaign.id);
      if (pending) continue;
      // A planner that keeps failing must not spin forever.
      const failed = this.db
        .query("SELECT COUNT(*) AS n FROM planning_requests WHERE campaign_id = ? AND status = 'failed'")
        .get(campaign.id) as { n: number };
      if (failed.n >= 3) {
        updateCampaign(this.db, campaign.id, { status: "exhausted", stopReason: "planning failed 3 times" }, now);
        continue;
      }
      // Do not plan into a busy chat: the prompt would be refused and the batch
      // would be wasted.
      const planningSession = getSession(this.db, campaign.session_id);
      if (planningSession) {
        try {
          if ((await this.runtime.getSession(planningSession.runtime_session_id)).status === "busy") continue;
        } catch {
          // Unreadable runtime: try anyway, proposePlan records a failure.
        }
      }
      const lastPlan = campaign.last_plan_id ? getPlan(this.db, campaign.last_plan_id) : null;
      if (lastPlan && !["done", "blocked", "cancelled"].includes(lastPlan.status)) {
        if (lastPlan.status === "draft" && this.config.policy.autoAcceptPlans) {
          const submitted = this.submitPlan(lastPlan.id);
          if (submitted.approval) await this.decide(submitted.approval.id, "approved", "campaign");
        }
        continue;
      }
      await this.proposePlan({
        sessionId: campaign.session_id,
        campaignId: campaign.id,
        goal: this.campaignGoalPrompt(campaign),
      });
      advanced++;
    }
    return advanced;
  }

  /** Gives the planner the goal, what is finished, and how to stop. */
  private campaignGoalPrompt(campaign: CampaignRow): string {
    const plans = this.db
      .query("SELECT * FROM plans WHERE campaign_id = ? ORDER BY created_at")
      .all(campaign.id) as PlanRow[];
    const completed: string[] = [];
    const blocked: string[] = [];
    for (const plan of plans) {
      for (const step of getPlanSteps(this.db, plan.id)) {
        if (step.status === "done") completed.push(`${step.title} (${plan.title})`);
        if (step.status === "blocked") blocked.push(`${step.key}: ${step.title} (${plan.title})`);
      }
    }
    const lastFailure = this.db
      .query(
        "SELECT error FROM planning_requests WHERE campaign_id = ? AND status = 'failed' ORDER BY created_at DESC LIMIT 1",
      )
      .get(campaign.id) as { error: string | null } | null;
    return [
      `Campaign goal: ${campaign.goal}`,
      "",
      completed.length
        ? `Already completed:\n${completed.map((c) => `- ${c}`).join("\n")}`
        : "Nothing is completed yet.",
      "",
      ...(blocked.length
        ? [
            `Blocked and unresolved:\n${blocked.map((b) => `- ${b}`).join("\n")}`,
            "Each blocked step is still broken. Include a repair step for it, or say explicitly why it is dropped.",
            "",
          ]
        : []),
      ...(lastFailure?.error
        ? [
            `The previous proposal was rejected: ${lastFailure.error}`,
            "Fix exactly that and reply again with one fenced json block.",
            "",
          ]
        : []),
      `This is batch ${campaign.plan_count + 1} of at most ${campaign.max_plans}. Propose the next batch of at most 4 steps that makes real progress.`,
      'If the goal is fully met, reply instead with a fenced json block: {"complete": true, "reason": "<why>"}.',
    ].join("\n");
  }

  stopCampaign(campaignId: string, reason = "stopped by user"): CampaignRow {
    return updateCampaign(this.db, campaignId, { status: "cancelled", stopReason: reason }, this.now);
  }

  listCampaigns(status?: CampaignStatus): CampaignRow[] {
    return listCampaigns(this.db, status);
  }

  /**
   * Approval creation is durable first, notification second: the row and an
   * outbox entry commit together, and the worker delivers to every channel.
   */
  requestApproval(input: Parameters<typeof createApproval>[1]): ApprovalRow {
    const approval = createApproval(this.db, input);
    const pending = (
      this.db.query("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get() as { n: number }
    ).n;
    this.metrics?.gauge("approvals_pending", pending);
    enqueueOutbox(this.db, {
      topic: "approval.created",
      payload: { approvalId: approval.id },
      dedupeKey: `approval:${approval.id}`,
      now: input.now,
    });
    return approval;
  }

  async notifyApproval(approvalId: string): Promise<void> {
    const approval = getApproval(this.db, approvalId);
    if (!approval || this.notifiers.length === 0) return;
    const payload = parseJson<Record<string, unknown>>(approval.payload_json, {});
    const message = {
      title: approval.kind,
      body: JSON.stringify(payload).slice(0, 1000),
      approvalId: approval.id,
      url: typeof payload.url === "string" ? payload.url : undefined,
    };
    const causes: string[] = [];
    const results = await Promise.allSettled(
      this.notifiers.map(async (notifier) => {
        try {
          await notifier.send(message);
        } catch (error) {
          causes.push(`${notifier.id}: ${error instanceof Error ? error.message : String(error)}`);
          this.logger.warn("approval notification failed", { notifier: notifier.id, approvalId, error: String(error) });
          throw error;
        }
      }),
    );
    if (results.every((result) => result.status === "rejected")) {
      // Keep the causes: the outbox needs to tell an outage from a bad payload.
      throw new ConductorError("internal", `every approval channel failed: ${causes.join("; ")}`, { approvalId }, true);
    }
  }

  private resolveRun(payload: Record<string, unknown>): RunRow | null {
    const key = payload.idempotencyKey;
    if (typeof key === "string") {
      const run = getRun(this.db, key);
      if (run) return run;
    }
    const sessionId = payload.sessionId;
    if (typeof sessionId !== "string") return null;
    return getActiveRunForSession(this.db, sessionId);
  }

  // ------------------------------------------------------------- workspaces

  registerWorkspace(input: { name: string; rootPath: string; policy?: unknown }): ReturnType<typeof getWorkspace> {
    const existing = this.db.query("SELECT * FROM workspaces WHERE root_path = ?").get(input.rootPath) as {
      id: string;
    } | null;
    if (existing) return getWorkspace(this.db, existing.id);
    const now = this.now;
    const id = ulid();
    this.db
      .query(
        "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, input.name, input.rootPath, toJson(input.policy ?? {}), now, now);
    return getWorkspace(this.db, id);
  }

  ensureSession(input: {
    workspaceId: string;
    runtime?: string;
    runtimeSessionId: string;
    mode?: SessionMode;
  }): SessionRow {
    return upsertSession(this.db, {
      workspaceId: input.workspaceId,
      runtime: input.runtime ?? this.runtime.id,
      runtimeSessionId: input.runtimeSessionId,
      mode: input.mode,
      now: this.now,
    });
  }

  setMode(sessionId: string, mode: SessionMode): SessionRow {
    return setSessionMode(this.db, sessionId, mode, this.now);
  }

  // ------------------------------------------------------- classification

  classifyRequest(request: string, options: { mode?: SessionMode; autoAccept?: boolean } = {}): Classification {
    return classify(request, {
      mode: options.mode ?? "auto",
      thresholds: {
        ask: this.config.classifier.askThreshold,
        propose: this.config.classifier.proposeThreshold,
      },
      autoAccept: options.autoAccept ?? this.config.policy.autoAcceptPlans,
    });
  }

  requestAttachment(sessionId: string, request: string): AttachmentResult {
    const session = getSession(this.db, sessionId);
    if (!session) throw new ConductorError("not_found", `session ${sessionId}`);
    const now = this.now;
    const classification = this.classifyRequest(request, { mode: session.mode });
    recordClassification(this.db, sessionId, {
      score: classification.score,
      reasons: classification.reasons,
      decision: classification.decision,
      requestHash: classification.requestHash,
      classifierVersion: classification.classifierVersion,
      now,
    });
    if (classification.decision === "attached") {
      this.attachSession(sessionId, "policy");
      return { classification };
    }
    if (classification.decision === "ephemeral" || classification.decision === "disabled") {
      return { classification };
    }
    const approval = this.requestApproval({
      sessionId,
      kind: "plan_approval",
      payload: { scope: "attachment", classification, request },
      channel: this.config.approvals.channels[0] ?? "cli",
      expiresAt: now + this.config.approvals.planExpiryMinutes * 60_000,
      now,
    });
    return { classification, approval };
  }

  attachSession(sessionId: string, actor: string): void {
    const session = getSession(this.db, sessionId);
    if (!session) throw new ConductorError("not_found", `session ${sessionId}`);
    const now = this.now;
    let lease = getActiveLease(this.db, sessionId);
    // An expired lease belongs to nobody: reclaim it instead of refusing forever.
    if (lease && lease.expires_at <= now) {
      releaseLease(this.db, lease.id, now);
      lease = null;
    }
    if (lease && lease.owner_id !== this.ownerId) {
      throw new ConductorError("lease_held", `session ${sessionId} is leased by ${lease.owner_id}`);
    }
    if (!lease || lease.expires_at <= now) {
      if (lease) releaseLease(this.db, lease.id, now);
      lease = acquireLease(this.db, {
        sessionId,
        ownerId: this.ownerId,
        ttlMs: this.config.daemon.leaseTtlMs,
        now,
      });
    }
    if (!lease) throw new ConductorError("lease_held", `could not acquire lease for ${sessionId}`);
    markSessionAttached(this.db, sessionId, now);
    audit(this.db, now, actor, "session.attached", "session", sessionId);
  }

  detachSession(sessionId: string, actor: string): void {
    const now = this.now;
    const lease = getActiveLease(this.db, sessionId);
    if (lease && lease.owner_id === this.ownerId) releaseLease(this.db, lease.id, now);
    markSessionDetached(this.db, sessionId, now);
    for (const plan of listPlans(this.db)) {
      if (plan.session_id === sessionId && (plan.status === "active" || plan.status === "blocked")) {
        pausePlan(this.db, plan.id, now, "session detached");
      }
    }
    audit(this.db, now, actor, "session.detached", "session", sessionId);
  }

  promote(sessionId: string, request: string, actor: string): Classification {
    const session = getSession(this.db, sessionId);
    if (!session) throw new ConductorError("not_found", `session ${sessionId}`);
    const classification = this.classifyRequest(request, { mode: "on", autoAccept: true });
    recordClassification(this.db, sessionId, {
      score: classification.score,
      reasons: classification.reasons,
      decision: "promoted",
      requestHash: classification.requestHash,
      classifierVersion: classification.classifierVersion,
      now: this.now,
    });
    this.attachSession(sessionId, actor);
    return classification;
  }

  issueApprovalToken(input: {
    kind: string;
    sessionId?: string | null;
    planId?: string | null;
    stepId?: string | null;
    payload: unknown;
  }): { approval: ApprovalRow; token: string } {
    const token = crypto.randomUUID().replace(/-/g, "");
    const now = this.now;
    const approval = this.requestApproval({
      sessionId: input.sessionId ?? null,
      planId: input.planId ?? null,
      stepId: input.stepId ?? null,
      kind: input.kind,
      payload: input.payload,
      channel: "mcp",
      expiresAt: now + this.config.approvals.mergeExpiryMinutes * 60_000,
      tokenHash: hashString(token),
      now,
    });
    return { approval, token };
  }

  consumeApprovalToken(token: string, kinds: string[]): ApprovalRow {
    return consumeApprovalTokenRow(this.db, token, kinds, this.now);
  }

  requireDestructiveToken(
    token: string | undefined,
    kinds: string[],
    request: { planId?: string | null; stepId?: string | null; sessionId?: string | null; payload: unknown },
  ): ApprovalRow {
    if (token) return this.consumeApprovalToken(token, kinds);
    const { approval } = this.issueApprovalToken({
      kind: "destructive_action",
      planId: request.planId,
      stepId: request.stepId,
      sessionId: request.sessionId,
      payload: request.payload,
    });
    throw new ConductorError("approval_required", "approval required for this destructive action", {
      approvalId: approval.id,
    });
  }

  updatePlan(planId: string, input: { title?: string; goal?: string; steps: StepInput[] }, actor: string): PlanRow {
    const now = this.now;
    return tx(this.db, () => {
      const plan = getPlan(this.db, planId);
      if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
      if (plan.status !== "draft" && plan.status !== "awaiting_approval") {
        throw new ConductorError("conflict", "only a draft or awaiting plan can be updated");
      }
      validatePlanSteps(input.steps);
      const version = plan.version + 1;
      this.db
        .query("UPDATE plans SET version = ?, title = ?, goal = ?, updated_at = ? WHERE id = ?")
        .run(version, input.title ?? plan.title, input.goal ?? plan.goal, now, planId);
      for (const step of input.steps) {
        const stepId = ulid();
        this.db
          .query(
            `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json,
             status, priority, max_attempts, attempt_count, model, runtime, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?, ?)`,
          )
          .run(
            stepId,
            planId,
            version,
            step.key,
            step.title,
            step.description,
            toJson(step.acceptance ?? []),
            toJson(step.dependsOn ?? []),
            step.priority ?? 0,
            step.maxAttempts ?? 3,
            step.model ?? null,
            step.runtime ?? null,
            now,
            now,
          );
        indexFor(this.db, "step", stepId, `${step.title} ${step.description}`, now);
      }
      indexFor(this.db, "plan", planId, `${input.title ?? plan.title} ${input.goal ?? plan.goal}`, now);
      this.db
        .query(
          "INSERT INTO plan_versions (id, plan_id, version, diff_json, author, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(ulid(), planId, version, toJson(input), actor, "plan update", now, now);
      refreshReadySteps(this.db, planId, now);
      audit(this.db, now, actor, "plan.updated", "plan", planId, undefined, { version });
      return getPlan(this.db, planId)!;
    });
  }

  async decide(
    approvalId: string,
    decision: "approved" | "denied",
    decidedBy: string,
    reason?: string,
  ): Promise<ApprovalRow & { token?: string }> {
    const now = this.now;
    const approval = decideApproval(this.db, { id: approvalId, decision, decidedBy, reason, now });
    const payload = parseJson<Record<string, unknown>>(approval.payload_json, {});
    if (payload.scope === "attachment" && approval.session_id) {
      const classification = payload.classification as Classification | undefined;
      if (decision === "approved") {
        this.attachSession(approval.session_id, decidedBy);
        if (classification) {
          recordClassification(this.db, approval.session_id, {
            score: classification.score,
            reasons: classification.reasons,
            decision: "attached",
            requestHash: classification.requestHash,
            classifierVersion: classification.classifierVersion,
            now,
          });
        }
      } else if (classification) {
        recordClassification(this.db, approval.session_id, {
          score: classification.score,
          reasons: classification.reasons,
          decision: "declined",
          requestHash: classification.requestHash,
          classifierVersion: classification.classifierVersion,
          now,
        });
      }
    } else if (payload.scope === "plan" && approval.plan_id) {
      if (decision === "approved") activatePlan(this.db, approval.plan_id, now);
      else cancelPlan(this.db, approval.plan_id, now, "plan denied");
    } else if (approval.kind === "permission_reply" && approval.session_id) {
      const session = getSession(this.db, approval.session_id);
      const requestId = payload.requestId;
      if (session && typeof requestId === "string") {
        try {
          await this.runtime.replyPermission(
            session.runtime_session_id,
            requestId,
            decision === "approved" ? "once" : "reject",
          );
        } catch (error) {
          this.logger.warn("permission reply failed", { approvalId, error: String(error) });
        }
      }
    }
    if (approval.kind === "destructive_action" && decision === "approved") {
      const token = crypto.randomUUID().replace(/-/g, "");
      this.db
        .query("UPDATE approvals SET token_hash = ?, updated_at = ? WHERE id = ?")
        .run(hashString(token), now, approvalId);
      return { ...getApproval(this.db, approvalId)!, token };
    }
    return getApproval(this.db, approvalId)!;
  }

  // ----------------------------------------------------------------- plans

  createPlan(input: {
    sessionId: string;
    title: string;
    goal: string;
    steps: StepInput[];
    author?: string;
    finalCheck?: AcceptanceCriterion[];
    requireApproach?: boolean;
  }): PlanRow {
    const session = getSession(this.db, input.sessionId);
    if (!session) throw new ConductorError("not_found", `session ${input.sessionId}`);
    if (!session.attached_at || session.detached_at) {
      throw new ConductorError("policy_denied", "session is not attached; accept the plan approval first");
    }
    if (this.config.policy.requireVisualEvidence) {
      for (const step of input.steps) {
        const uiText = `${step.title} ${step.description} ${JSON.stringify(step.acceptance ?? [])}`;
        // `.vela` is a test workload, not a UI signal Conductor should know.
        const touchesUi = /(^|[\s/])(ui|desktop|web)\//i.test(uiText) || /\.(tsx|jsx|html|css|scss)\b/i.test(uiText);
        const hasArtifact = (step.acceptance ?? []).some(
          (criterion) => (criterion as { kind?: string } | null)?.kind === "artifact",
        );
        if (touchesUi && !hasArtifact) {
          throw new ConductorError(
            "invalid_input",
            `step ${step.key} touches a UI surface but has no artifact acceptance (screenshot or recording)`,
            { stepKey: step.key },
          );
        }
      }
    }
    if (this.config.policy.requireStrongAcceptance) {
      for (const step of input.steps) {
        const lint = lintAcceptance(step.acceptance as AcceptanceCriterion[] | undefined);
        if (lint.level === "warn") {
          throw new ConductorError("invalid_input", `step ${step.key} has weak acceptance criteria`, lint.findings);
        }
      }
    }
    const requireApproach = input.requireApproach ?? this.config.policy.requireApproach;
    const steps: StepInput[] = requireApproach
      ? [
          {
            key: APPROACH_STEP_KEY,
            title: "Write the approach",
            description:
              "Before any code, write a short approach: what you will change, in what order, and how you will prove it. Write it to .conductor/approach.md. Do not modify source files in this step.",
            acceptance: [{ kind: "file", path: APPROACH_FILE, exists: true }],
          },
          ...input.steps.map((step) => ({
            ...step,
            dependsOn: [...new Set([APPROACH_STEP_KEY, ...(step.dependsOn ?? [])])],
          })),
        ]
      : input.steps;
    return createPlanRow(this.db, {
      sessionId: input.sessionId,
      title: input.title,
      goal: input.goal,
      steps,
      finalCheck: input.finalCheck,
      author: input.author ?? "system",
      now: this.now,
    });
  }

  submitPlan(planId: string): { plan: PlanRow; approval: ApprovalRow | null } {
    const now = this.now;
    const plan = submitPlanRow(this.db, planId, now);
    if (this.config.policy.autoAcceptPlans) {
      return { plan: activatePlan(this.db, planId, now), approval: null };
    }
    const approval = this.requestApproval({
      sessionId: plan.session_id,
      planId,
      kind: "plan_approval",
      payload: { scope: "plan", title: plan.title, steps: getPlanSteps(this.db, planId).length },
      channel: this.config.approvals.channels[0] ?? "cli",
      expiresAt: now + this.config.approvals.planExpiryMinutes * 60_000,
      now,
    });
    return { plan, approval };
  }

  approvePlan(planId: string, decidedBy: string, reason?: string): Promise<ApprovalRow> {
    const approval = listApprovals(this.db, "pending").find((a) => a.plan_id === planId && a.kind === "plan_approval");
    if (!approval) throw new ConductorError("not_found", "no pending approval for this plan");
    return this.decide(approval.id, "approved", decidedBy, reason);
  }

  pausePlan(planId: string): PlanRow {
    return pausePlan(this.db, planId, this.now);
  }

  resumePlan(planId: string): PlanRow {
    return resumePlan(this.db, planId, this.now);
  }

  cancelPlan(planId: string, reason?: string): PlanRow {
    return cancelPlan(this.db, planId, this.now, reason);
  }

  unblockStep(stepId: string): StepRow {
    return unblockStepRow(this.db, stepId, this.now);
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
          await this.deliverWriteBack(payload.planId, payload.taskId);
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

  /**
   * The plan is a document in the workspace, not a paragraph repeated in every
   * prompt. It is regenerated right before each dispatch so it is always the
   * state the agent is about to act on.
   */
  writePlanDocument(plan: PlanRow, current: StepRow, rootPath: string): string {
    const relative = `.conductor/plans/${plan.id}.md`;
    const absolute = resolveInside(rootPath, relative);
    const steps = getPlanSteps(this.db, plan.id);
    const box = (status: string) => (status === "done" ? "[x]" : status === "cancelled" ? "[-]" : "[ ]");
    const lines = [
      `# Plan: ${plan.title}`,
      "",
      `Goal: ${plan.goal}`,
      `Status: ${plan.status} (version ${plan.version})`,
      `Current step: ${current.key}`,
      "",
      "## Steps (authoritative)",
      ...steps.map(
        (s) => `- ${box(s.status)} ${s.key}: ${s.title} [${s.status}, attempts ${s.attempt_count}/${s.max_attempts}]`,
      ),
      "",
      ...(steps.some((s) => s.key === APPROACH_STEP_KEY) ? [`Approach file: ${APPROACH_FILE}`, ""] : []),
      "## Rules",
      "- Work only inside the workspace root.",
      "- Do not push to the default branch. Use the conductor/ branch prefix.",
      "- Never force push and never delete branches.",
      "- Do not print or commit secrets, including the .conductor directory.",
      "",
      "## Step details",
      ...steps.flatMap((s) => [
        `### ${s.key}: ${s.title}`,
        s.description,
        `Acceptance: ${s.acceptance_json}`,
        s.depends_on_json !== "[]" ? `Depends on: ${s.depends_on_json}` : "",
        "",
      ]),
      "Continue from the current step. Do not restart completed steps.",
    ].filter((line) => line !== "");
    mkdirSync(join(absolute, ".."), { recursive: true });
    writeFileSync(absolute, `${lines.join("\n")}\n`);
    return relative;
  }

  /**
   * An explicit profile wins. `auto` reads the plan: a step that runs a command
   * or describes a code change gets the deliberate discipline.
   */
  resolvePromptProfile(planId: string): "concise" | "deliberate" {
    const configured = this.config.prompt.profile;
    if (configured === "concise" || configured === "deliberate") return configured;
    const codey = getPlanSteps(this.db, planId).some((step) => {
      const acceptance = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []);
      if (acceptance.some((criterion) => criterion.kind === "command")) return true;
      return /\b(fix|implement|build|refactor|migrate|debug)\b/i.test(`${step.title} ${step.description}`);
    });
    return codey ? "deliberate" : "concise";
  }

  /**
   * AGENTS.md re-injected after a handoff, bounded and read only inside the
   * workspace root. A symlink that escapes the root is never followed.
   */
  private projectRules(session: SessionRow): string | undefined {
    const workspace = getWorkspace(this.db, session.workspace_id);
    if (!workspace) return undefined;
    let text: string;
    try {
      const path = resolveInside(workspace.root_path, "AGENTS.md");
      if (!existsSync(path)) return undefined;
      text = readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
    const cap = this.config.compaction.contextReinjectTokens;
    const lines: string[] = [];
    for (const line of text.split("\n")) {
      if (estimateTokens([...lines, line].join("\n")) > cap) {
        lines.push("[...truncated]");
        break;
      }
      lines.push(line);
    }
    return lines.join("\n");
  }

  /** Recalled memories for a step, rendered and capped by memory.maxTokens. */
  private memoryFor(step: StepRow, plan: PlanRow): string | undefined {
    const session = getSession(this.db, plan.session_id);
    if (!session) return undefined;
    const hits = recall(this.db, `${plan.goal} ${step.title} ${step.description}`, {
      workspaceId: session.workspace_id,
      limit: 10,
    });
    const lines: string[] = [];
    for (const hit of hits) {
      const candidate = [...lines, `- ${hit.text}`].join("\n");
      if (estimateTokens(candidate) > this.config.memory.maxTokens) break;
      lines.push(`- ${hit.text}`);
    }
    return lines.length ? lines.join("\n") : undefined;
  }

  composeForStep(
    step: StepRow,
    plan: PlanRow,
    options: { planDocumentPath?: string; contextPressure?: boolean } = {},
  ): ComposedPrompt {
    const rulesSession = options.contextPressure ? getSession(this.db, plan.session_id) : null;
    const acceptance = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []);
    const verification = acceptanceToCommand(acceptance);
    const previousRun = getLatestRunForStep(this.db, step.id);
    const previousAttempt = previousRun
      ? (this.db.query("SELECT * FROM attempts WHERE run_id = ? ORDER BY number DESC LIMIT 1").get(previousRun.id) as {
          failure_json: string | null;
        } | null)
      : null;
    // A verification failure writes failure_json. A failed or stalled turn only
    // writes the run summary, so fall back to it: the repair prompt must carry
    // what actually went wrong either way.
    const failure = previousAttempt?.failure_json
      ? parseJson<{ summary?: string; output?: string }>(previousAttempt.failure_json, {})
      : previousRun?.summary && ["failed", "uncertain", "cancelled"].includes(previousRun.status)
        ? { summary: previousRun.summary, output: "" }
        : undefined;
    const artifactPaths = previousRun
      ? (this.db.query("SELECT path FROM artifacts WHERE run_id = ?").all(previousRun.id) as { path: string }[]).map(
          (a) => a.path,
        )
      : [];
    const hasApproach = getPlanSteps(this.db, plan.id).some((s) => s.key === APPROACH_STEP_KEY);
    // Every prompt is a delta: the step, its acceptance, the last failure and
    // the verification command. The plan lives in the plan document, not here.
    return composePrompt(
      {
        goal: plan.goal,
        step: { key: step.key, title: step.title, description: step.description },
        acceptance,
        constraints: [],
        context: {
          planDocumentPath: options.planDocumentPath,
          artifactPaths,
          approachFile: hasApproach ? APPROACH_FILE : undefined,
          contextPressure: options.contextPressure,
          memory: this.memoryFor(step, plan),
          projectRules: rulesSession ? this.projectRules(rulesSession) : undefined,
          checkpoint: rulesSession
            ? renderCheckpoint(buildCheckpoint(this.db, plan.id), this.config.compaction.checkpointTokens)
            : undefined,
          skills: renderSkills(
            selectSkills(this.skills, {
              text: `${plan.goal}\n${step.title}\n${step.description}`,
              limit: this.config.skills.limit,
              maxTokens: this.config.skills.maxTokens,
            }),
          ),
        },
        previousAttempt: failure
          ? { summary: failure.summary ?? "previous attempt failed", exitCode: null, outputTail: failure.output ?? "" }
          : step.verifier_feedback
            ? {
                summary: `Independent review rejected the work: ${step.verifier_feedback}`,
                exitCode: null,
                outputTail: "",
              }
            : undefined,
        notDo: ["Do not modify unrelated files.", "Do not commit the .conductor directory."],
        verification,
      },
      {
        tokenBudget: this.config.prompt.tokenBudget,
        secrets: [this.config.runtime.token].filter((s): s is string => !!s),
        delta: true,
        deliberate: this.resolvePromptProfile(plan.id) === "deliberate",
      },
    );
  }

  async dispatchReadySteps(limit = this.config.tuning.dispatchBatch): Promise<number> {
    return dispatchReadySteps(this, limit);
  }

  async startStep(stepId: string): Promise<boolean> {
    return startStep(this, stepId);
  }

  /**
   * A blocked step is not necessarily a dead end. Escalate it once: extra
   * attempts, the stronger role model, and the plan reopened if it was blocked.
   * `escalated_at` guarantees it happens at most once per step.
   */
  async escalateBlockedSteps(): Promise<number> {
    const escalation = this.config.policy.escalation;
    if (!escalation.enabled) return 0;
    const now = this.now;
    const steps = this.db
      .query(
        `SELECT s.* FROM steps s JOIN plans p ON p.id = s.plan_id
         WHERE s.status = 'blocked' AND s.escalated_at IS NULL AND p.status IN ('active','blocked')
         ORDER BY s.priority DESC, s.created_at`,
      )
      .all() as StepRow[];
    const health = new SqliteModelHealth(this.db);
    let escalated = 0;
    for (const step of steps) {
      const plan = getPlan(this.db, step.plan_id);
      if (!plan) continue;
      const resolved = resolveModel({ roles: this.config.models.roles }, escalation.role, health, now);
      const changed = tx(this.db, () => {
        const updated = this.db
          .query(
            `UPDATE steps SET status = 'ready', max_attempts = max_attempts + ?, model = COALESCE(?, model),
               escalated_at = ?, updated_at = ?
             WHERE id = ? AND status = 'blocked' AND escalated_at IS NULL`,
          )
          .run(escalation.extraAttempts, resolved.model, now, now, step.id).changes;
        if (updated !== 1) return 0;
        audit(this.db, now, "system", "step.escalated", "step", step.id, undefined, {
          extraAttempts: escalation.extraAttempts,
          model: resolved.model,
          role: escalation.role,
        });
        enqueueOutbox(this.db, {
          topic: "step.escalated",
          payload: { stepId: step.id, planId: plan.id, model: resolved.model },
          dedupeKey: `escalation:${step.id}`,
          now,
        });
        if (plan.status === "blocked") {
          this.db
            .query("UPDATE plans SET status = 'active', updated_at = ? WHERE id = ? AND status = 'blocked'")
            .run(now, plan.id);
        }
        return updated;
      });
      escalated += changed;
    }
    return escalated;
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
    const period = new Date(now).toISOString().slice(0, 10);
    const limits = this.config.budgets.day ?? this.config.budgets.workspace;
    return ensureBudget(this.db, {
      scope: "day",
      scopeId: workspaceId,
      period,
      limits: limits
        ? {
            maxTokens: limits.maxTokens,
            maxMinutes: limits.maxMinutes,
            maxAttempts: limits.maxAttempts,
            maxConcurrent: limits.maxConcurrent,
          }
        : undefined,
      now,
    });
  }

  // ---------------------------------------------------------------- tick

  heartbeatOwnedLeases(): number {
    const now = this.now;
    const rows = this.db.query("SELECT * FROM leases WHERE owner_id = ? AND released_at IS NULL").all(this.ownerId) as {
      id: string;
    }[];
    let beat = 0;
    for (const row of rows) {
      if (
        heartbeatLease(this.db, { leaseId: row.id, ownerId: this.ownerId, ttlMs: this.config.daemon.leaseTtlMs, now })
      )
        beat++;
    }
    return beat;
  }

  /** Sounds once per finished turn and once per terminal plan, based on what changed since the tick started. */
  private playSounds(since: number): void {
    const ended = this.db
      .query("SELECT COUNT(*) AS n FROM runs WHERE ended_at >= ? AND status IN ('succeeded','failed','cancelled')")
      .get(since) as { n: number };
    if (ended.n > 0) this.sound.play("turn");
    const finished = this.db
      .query("SELECT COUNT(*) AS n FROM plans WHERE updated_at >= ? AND status IN ('done','blocked','cancelled')")
      .get(since) as { n: number };
    if (finished.n > 0) this.sound.play("plan");
  }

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
    const rows = this.db
      .query(
        `SELECT p.id AS plan_id, t.id AS task_id FROM plans p
         JOIN tasks t ON t.plan_id = p.id
         WHERE p.status IN ('done','blocked')`,
      )
      .all() as { plan_id: string; task_id: string }[];
    let queued = 0;
    for (const row of rows) {
      const inserted = enqueueOutbox(this.db, {
        topic: "integration.write_back",
        payload: { planId: row.plan_id, taskId: row.task_id },
        dedupeKey: `writeback:${row.plan_id}`,
        now,
      });
      if (inserted) queued++;
    }
    return queued;
  }

  private async deliverWriteBack(planId: string, taskId: string): Promise<void> {
    const plan = getPlan(this.db, planId);
    const task = getTask(this.db, taskId);
    if (!plan || !task) return;
    if (!this.config.integrations[task.source]?.writeBack) return;
    const integration = this.integrations.find((i) => i.id === task.source);
    if (!integration?.report) return;
    const steps = getPlanSteps(this.db, plan.id);
    const done = steps.filter((s) => s.status === "done").length;
    const blocked = steps.filter((s) => s.status === "blocked").map((s) => s.key);
    await integration.report({
      title: `Conductor: ${plan.title} is ${plan.status}`,
      body: `${done}/${steps.length} steps done${blocked.length ? `, blocked: ${blocked.join(", ")}` : ""}.`,
      url: task.url ?? undefined,
      sourceId: task.source_id,
      idempotencyKey: `writeback:${plan.id}`,
    });
  }

  /**
   * The safe-boundary compaction: never while a run is in flight, always
   * recoverable (the tape is untouched), always audited and verified by a canary
   * on the next prompt.
   */
  /**
   * The canary reply is the direct evidence that the compacted context still
   * carries the task. A failure re-injects the handoff; either way the outcome
   * is recorded so the policy can be tuned from data.
   */
  checkCanaryOutcome(run: RunRow, payload: Record<string, unknown>, now: number): void {
    const session = getSession(this.db, run.session_id);
    if (!session?.canary_pending_at) return;
    const expected = parseJson<{
      goal: string;
      stepKey: string;
      acceptance: string;
      nextAction: string;
    } | null>(session.canary_expected_json, null);
    const summary = typeof payload.summary === "string" ? payload.summary : "";
    const result = expected ? checkCanary(summary, expected) : { ok: true, wrong: [] as string[] };
    const duration = run.started_at !== null ? now - run.started_at : null;
    const baseline = this.db
      .query(
        `SELECT AVG(ended_at - started_at) AS avg FROM (SELECT started_at, ended_at FROM runs
         WHERE session_id = ? AND status = 'succeeded' AND ended_at IS NOT NULL ORDER BY created_at DESC LIMIT 5)`,
      )
      .get(session.id) as { avg: number | null };
    this.db
      .query("UPDATE sessions SET canary_pending_at = NULL, canary_expected_json = NULL, updated_at = ? WHERE id = ?")
      .run(now, session.id);
    if (result.ok) {
      audit(this.db, now, "system", "session.canary_passed", "session", session.id);
    } else {
      this.db.query("UPDATE sessions SET force_handoff_at = ? WHERE id = ?").run(now, session.id);
      audit(this.db, now, "system", "session.canary_failed", "session", session.id, undefined, {
        wrong: result.wrong,
      });
    }
    audit(this.db, now, "system", "session.compaction_outcome", "session", session.id, undefined, {
      canaryPassed: result.ok,
      runDurationMs: duration,
      baselineAvgMs: baseline.avg,
      improved: duration !== null && baseline.avg !== null ? duration <= baseline.avg : null,
    });
  }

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
    this.playSounds(now);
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
