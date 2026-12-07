import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { lintAcceptance } from "./acceptance";
import { recordArtifact } from "./capabilities/artifacts";
import { acquireLease, expireLeases, getActiveLease, heartbeatLease, releaseLease } from "./capabilities/leases";
import { type Classification, classify } from "./classifier";
import {
  buildCanary,
  buildCheckpoint,
  checkCanary,
  decideCompaction,
  designReviewSections,
  expectedCanary,
  type PressureSignals,
  projectSession,
  renderCheckpoint,
} from "./compaction";
import {
  type ApprovalRow,
  activatePlan,
  appendAttempt,
  audit,
  beginStepAttempt,
  blockStep,
  type CampaignRow,
  type CampaignStatus,
  cancelPlan,
  chargeBudget,
  checkBudget,
  claimOutbox,
  completeOutbox,
  completeVerification,
  countRunningRunsForWorkspace,
  createApproval,
  createCampaign,
  createPlanningRequest,
  createPlan as createPlanRow,
  decideApproval,
  type EventRow,
  enqueueOutbox,
  ensureBudget,
  evaluatePlan,
  expireApprovals,
  finishRun,
  getActiveRunForSession,
  getApproval,
  getCampaign,
  getEvent,
  getIntegrationCursor,
  getLatestRunForStep,
  getPlan,
  getPlanningRequest,
  getPlanSteps,
  getRun,
  getSession,
  getStep,
  getTask,
  getWorkspace,
  indexFor,
  ingestEvent,
  listApprovals,
  listCampaigns,
  listPlans,
  listRuns,
  listTasks,
  type MemoryRow,
  markEventProcessed,
  markRunRunning,
  markSessionAttached,
  markSessionDetached,
  type PlanningRequestRow,
  type PlanRow,
  pausePlan,
  type RunRow,
  recall,
  recordBudgetLedger,
  recordClassification,
  recoverOutbox,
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
  setFinalCheckStatus,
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
import { closestModels, type ModelCatalogEntry, type ModelCatalogSource, writeJsonAtomic } from "./model-catalog";
import type { Notifier } from "./notify";
import { OAuthClient } from "./oauth";
import { createDraftPlan, extractFencedJson, parsePlanProposal, validateProposal } from "./planner";
import { requestFromPayload, resolvePermission } from "./policy";
import { SessionPool } from "./pool";
import { type ComposedPrompt, composePrompt, estimateTokens } from "./prompt";
import {
  estimatedCost,
  inferRole,
  type ModelRole,
  type ModelSpecInput,
  modelCost,
  parseModelSpec,
  readUsage,
  resolveModel,
  SqliteModelHealth,
} from "./routing";
import type { ModelTarget, RuntimeAdapter, RuntimeEvent, TrackedRun } from "./runtime";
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
import { loadSkills, renderSkills, type Skill, selectSkills } from "./skills";
import { type SoundPlayer, silentSound } from "./sound";
import type { Tracer } from "./tracing";
import {
  type AcceptanceCriterion,
  acceptanceToCommand,
  attributeFailure,
  type JudgeContext,
  runAcceptance,
} from "./verify";

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function jsonLogger(level: string = "info"): Logger {
  const order = ["debug", "info", "warn", "error"];
  const min = order.indexOf(level) < 0 ? 1 : order.indexOf(level);
  const emit = (lvl: string, message: string, fields?: Record<string, unknown>) => {
    if (order.indexOf(lvl) < min) return;
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: lvl, msg: message, ...(fields ?? {}) }));
  };
  return {
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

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

export interface RecoveryReport {
  expiredLeases: number;
  uncertainRuns: number;
  cancelledRuns: number;
  recoveredOutbox: number;
  expiredApprovals: number;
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

/** A campaign ends when the planner replies with {"complete": true}. */
export const EFFORT_LEVELS = ["low", "medium", "high", "max"] as const;

/** One level more reasoning effort, or null when there is nothing to raise. */
export function nextEffort(current: string | null | undefined): string | null {
  if (!current) return null;
  const index = EFFORT_LEVELS.indexOf(current as (typeof EFFORT_LEVELS)[number]);
  if (index < 0 || index >= EFFORT_LEVELS.length - 1) return null;
  return EFFORT_LEVELS[index + 1] ?? null;
}

export function kindRole(kind: "explore" | "review" | "implement" | "test"): "plan" | "execute" | "review" {
  if (kind === "explore") return "plan";
  if (kind === "review") return "review";
  return "execute";
}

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
  private readonly configPath?: string;
  private readonly modelCatalogSource?: ModelCatalogSource;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly integrations: Integration[];
  readonly ownerId: string;
  readonly workspaceRoot: string;
  private judge?: ConductorOptions["judge"];
  private logger: Logger;
  private notifiers: Notifier[];
  private skills: Skill[];
  private pool: SessionPool;
  private health: ConnectionHealth;
  private metrics?: Metrics;
  private sound: SoundPlayer;
  private tracer?: Tracer;
  private reauthOAuth?: (capture: (url: string) => void) => OAuthClient;
  private reauthMintCode?: () => { code: string; expiresAt: string };
  private handlers: Record<string, (event: EventRow, now: number) => void> = {};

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
    this.handlers = this.buildHandlers();
  }

  private get now(): number {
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
        this.settleRunUsage(run.id, now);
        this.checkCanaryOutcome(run, payload, now);
        this.metrics?.increment("runs_succeeded");
      },
      run_failed: (event, now) => {
        const payload = parseJson<Record<string, unknown>>(event.payload_json, {});
        const run = this.resolveRun(payload);
        if (!run) return;
        const retryable = payload.retryable !== false;
        finishRunFailed(this.db, run.id, retryable, payload, now);
        this.settleRunUsage(run.id, now);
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
  private requestApproval(input: Parameters<typeof createApproval>[1]): ApprovalRow {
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
    const row = this.db
      .query("SELECT * FROM approvals WHERE token_hash = ? AND status IN ('pending','approved') AND expires_at > ?")
      .get(hashString(token), this.now) as ApprovalRow | null;
    if (!row || !kinds.includes(row.kind)) {
      throw new ConductorError("approval_required", "a valid approval token is required for this action");
    }
    this.db.query("UPDATE approvals SET token_hash = NULL, updated_at = ? WHERE id = ?").run(this.now, row.id);
    return row;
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
    if (!this.runtime.poll) return [];
    // Active runs come from the database, so a restarted process still watches
    // turns that the previous process dispatched.
    const tracked = this.db
      .query(
        `SELECT r.id AS runId, s.runtime_session_id AS sessionId,
           (SELECT a.result FROM attempts a WHERE a.run_id = r.id ORDER BY a.number DESC LIMIT 1) AS runtimeRunId
         FROM runs r JOIN sessions s ON s.id = r.session_id
         WHERE r.status IN ('running','queued','uncertain')`,
      )
      .all() as TrackedRun[];
    return this.runtime.poll(tracked);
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
    const now = this.now;
    const plans = this.db
      .query("SELECT * FROM plans WHERE status = 'active' AND final_check_status = 'pending'")
      .all() as PlanRow[];
    let ran = 0;
    for (const plan of plans) {
      const steps = getPlanSteps(this.db, plan.id);
      const settled = steps.every((s) => s.status === "done" || s.status === "cancelled");
      if (!settled) continue;
      const session = getSession(this.db, plan.session_id);
      const workspace = session ? getWorkspace(this.db, session.workspace_id) : null;
      if (!workspace) continue;
      const criteria = parseJson<AcceptanceCriterion[]>(plan.final_check_json, []);
      const result = await runAcceptance(criteria, {
        workspaceRoot: workspace.root_path,
        maxOutputBytes: this.config.tuning.verifyOutputBytes,
      });
      ran++;
      tx(this.db, () => {
        if (result.passed) {
          setFinalCheckStatus(this.db, plan.id, "passed", now);
          evaluatePlan(this.db, plan.id, now);
          audit(this.db, now, "system", "plan.final_check_passed", "plan", plan.id);
        } else {
          setFinalCheckStatus(this.db, plan.id, "failed", now);
          this.db
            .query("UPDATE plans SET status = 'blocked', updated_at = ? WHERE id = ? AND status = 'active'")
            .run(now, plan.id);
          audit(this.db, now, "system", "plan.final_check_failed", "plan", plan.id, undefined, {
            summary: result.failureSummary,
            output: result.outputTail,
          });
        }
      });
      this.logger.info("final gate ran", { planId: plan.id, passed: result.passed });
    }
    return ran;
  }

  // ---------------------------------------------------------------- verify

  async verifyStep(step: StepRow): Promise<boolean> {
    if (step.status !== "verifying") return false;
    const plan = getPlan(this.db, step.plan_id);
    if (!plan) return false;
    const session = getSession(this.db, plan.session_id);
    if (!session) return false;
    const workspace = getWorkspace(this.db, session.workspace_id);
    if (!workspace) return false;
    const criteria = parseJson<AcceptanceCriterion[]>(step.acceptance_json, []);
    const run = getLatestRunForStep(this.db, step.id);
    const span = this.tracer?.startSpan("conductor.verify", {
      planId: plan.id,
      stepKey: step.key,
      ...(run ? { runId: run.id } : {}),
    });
    const result = await runAcceptance(criteria, {
      workspaceRoot: workspace.root_path,
      judge: this.judge,
      stepTitle: step.title,
      maxOutputBytes: this.config.tuning.verifyOutputBytes,
      defaultTimeoutMs: this.config.acceptance.defaultTimeoutMs,
      db: this.db,
    });
    span?.end(result.passed ? "ok" : "error", {
      criteria: criteria.length,
      failures: result.results.filter((r) => !r.passed).length,
    });
    // Acceptance passed but the step asks for an independent verdict first.
    if (result.passed && step.verifier_json && !step.verifier_plan_id) {
      await this.spawnVerifier(step, plan, session, workspace, this.now);
      return false;
    }
    // If the failure only names files this step never touched, it is not ours
    // to retry: block once instead of burning every attempt.
    let retryable = result.retryable;
    let failureSummary = result.failureSummary;
    if (!result.passed && retryable) {
      const changed = this.changedFiles(workspace.root_path);
      // Attribution needs a known change set; without git there is nothing to compare.
      const attribution =
        changed.length > 0 ? attributeFailure(`${result.failureSummary}\n${result.outputTail}`, changed) : null;
      if (attribution && !attribution.related) {
        retryable = false;
        failureSummary = `unrelated failure (no changed file in the output; saw ${attribution.foreignFiles
          .slice(0, 3)
          .join(", ")}): ${result.failureSummary}`;
        audit(this.db, this.now, "system", "step.failure_unrelated", "step", step.id, undefined, {
          mentioned: attribution.mentioned.slice(0, 10),
          changed: changed.slice(0, 10),
        });
      }
    }
    const now = this.now;
    tx(this.db, () => {
      if (!result.passed && run) {
        const failure = {
          summary: failureSummary,
          output: result.outputTail,
          retryable,
        };
        this.db
          .query("UPDATE runs SET summary = ?, updated_at = ? WHERE id = ?")
          .run(`${result.failureSummary}\n${result.outputTail}`.slice(0, 4000), now, run.id);
        this.db
          .query("UPDATE attempts SET failure_json = ?, updated_at = ? WHERE run_id = ?")
          .run(toJson(failure), now, run.id);
      }
      completeVerification(this.db, {
        stepId: step.id,
        passed: result.passed,
        retryable,
        now,
        failure: failureSummary,
      });
    });
    if (!result.passed) this.metrics?.increment("verifications_failed");
    this.logger.info("step verified", { stepId: step.id, passed: result.passed, retryable });
    return result.passed;
  }

  async verifyPendingSteps(limit = this.config.tuning.verifyBatch): Promise<number> {
    const steps = this.db
      .query("SELECT * FROM steps WHERE status = 'verifying' ORDER BY updated_at LIMIT ?")
      .all(limit) as StepRow[];
    let verified = 0;
    for (const step of steps) {
      if (await this.verifyStep(step)) verified++;
    }
    return verified;
  }

  // --------------------------------------------------------------- dispatch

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

  /**
   * A full disk corrupts SQLite and loses work, so dispatch stops before it
   * happens. The audit entry is throttled to one per minute.
   */
  private diskGuard(): boolean {
    let free: number;
    try {
      const stats = statfsSync(this.workspaceRoot);
      free = stats.bavail * stats.bsize;
    } catch {
      return true; // cannot measure, do not block
    }
    if (free >= this.config.daemon.minFreeBytes) return true;
    const now = this.now;
    const last = this.db.query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'daemon.disk_low'").get() as {
      at: number | null;
    };
    if (!last.at || now - last.at >= 60_000) {
      audit(this.db, now, "system", "daemon.disk_low", "workspace", this.workspaceRoot, undefined, {
        freeBytes: free,
        minFreeBytes: this.config.daemon.minFreeBytes,
      });
    }
    return false;
  }

  async dispatchReadySteps(limit = this.config.tuning.dispatchBatch): Promise<number> {
    if (this.isKilled()) return 0;
    if (!this.diskGuard()) return 0;
    const candidates = this.db
      .query(
        `SELECT s.* FROM steps s JOIN plans p ON p.id = s.plan_id
         WHERE p.status = 'active' AND s.status IN ('ready','repairing')
         ORDER BY s.priority DESC, s.created_at LIMIT ?`,
      )
      .all(limit) as StepRow[];
    let dispatched = 0;
    for (const step of candidates) {
      if (await this.dispatchStep(step)) dispatched++;
    }
    return dispatched;
  }

  async startStep(stepId: string): Promise<boolean> {
    const step = getStep(this.db, stepId);
    if (!step) throw new ConductorError("not_found", `step ${stepId}`);
    if (step.status !== "ready" && step.status !== "repairing") {
      throw new ConductorError("conflict", `step is ${step.status}`);
    }
    return this.dispatchStep(step);
  }

  /**
   * Resolves the runtime and session a step runs in. A step may name a runtime;
   * otherwise it uses the plan's session runtime. A workspace can hold one
   * session per runtime, so a different runtime means a different session.
   */
  private resolveTarget(
    step: StepRow,
    session: SessionRow,
  ): { adapter: RuntimeAdapter; target: SessionRow } | { error: string } {
    const runtimeName = step.runtime ?? session.runtime;
    const adapter = this.runtimes[runtimeName] ?? (this.runtime.id === runtimeName ? this.runtime : null);
    if (!adapter) return { error: `unknown runtime: ${runtimeName}` };
    if (runtimeName === session.runtime) return { adapter, target: session };
    const target = this.db
      .query(
        "SELECT * FROM sessions WHERE workspace_id = ? AND runtime = ? AND detached_at IS NULL ORDER BY created_at LIMIT 1",
      )
      .get(session.workspace_id, runtimeName) as SessionRow | null;
    if (!target) return { error: `no session for runtime ${runtimeName} in this workspace` };
    return { adapter, target };
  }

  private async dispatchStep(step: StepRow): Promise<boolean> {
    const plan = getPlan(this.db, step.plan_id);
    if (plan?.status !== "active") return false;
    const session = getSession(this.db, plan.session_id);
    if (!session) return false;
    const resolvedTarget = this.resolveTarget(step, session);
    if ("error" in resolvedTarget) {
      blockStep(this.db, step.id, this.now, resolvedTarget.error);
      evaluatePlan(this.db, step.plan_id, this.now);
      return false;
    }
    const { adapter, target } = resolvedTarget;
    // A delegate step expands into a child plan instead of sending a prompt.
    const delegate = parseJson<{
      title: string;
      goal: string;
      steps: StepInput[];
      kind?: "explore" | "review" | "implement" | "test";
      tier?: "small" | "standard" | "large";
    } | null>(step.delegate_json, null);
    if (delegate && !step.child_plan_id) {
      // A warm subagent session is reused when the pool has one for this role.
      const role = delegate.kind ? kindRole(delegate.kind) : "execute";
      let childSessionId = session.id;
      if (this.config.pool.maxIdle > 0 && adapter.createSession) {
        const pooled = this.pool.acquire(role);
        if (pooled) {
          childSessionId = pooled.id;
          audit(this.db, this.now, "system", "session.reused", "session", pooled.id, undefined, { role });
        } else {
          const workspaceForChild = getWorkspace(this.db, session.workspace_id);
          try {
            const created = await adapter.createSession(
              { id: workspaceForChild!.id, rootPath: workspaceForChild!.root_path },
              { title: `Subagent: ${delegate.title}`, message: "Reply with exactly: ready" },
            );
            const childSession = upsertSession(this.db, {
              workspaceId: workspaceForChild!.id,
              runtime: adapter.id,
              runtimeSessionId: created.id,
              now: this.now,
            });
            markSessionAttached(this.db, childSession.id, this.now);
            childSessionId = childSession.id;
            audit(this.db, this.now, "system", "session.pool_created", "session", childSession.id, undefined, { role });
          } catch {
            childSessionId = session.id;
          }
        }
      }
      const child = createPlanRow(this.db, {
        sessionId: childSessionId,
        title: delegate.title,
        goal: delegate.goal,
        steps: delegate.steps,
        parentPlanId: plan.id,
        parentStepId: step.id,
        author: "delegation",
        now: this.now,
      });
      const changed = this.db
        .query(
          "UPDATE steps SET child_plan_id = ?, status = 'running', updated_at = ? WHERE id = ? AND status IN ('ready','repairing')",
        )
        .run(child.id, this.now, step.id).changes;
      if (changed === 1) {
        // Kind selects the model role, tier the position in that role's catalog.
        let model: string | null = null;
        if (delegate.kind) {
          const role = kindRole(delegate.kind);
          const catalog = this.config.models.roles[role] ?? [];
          const position = (spec: { model: string }) =>
            catalog.findIndex((candidate) => parseModelSpec(candidate).model === spec.model);
          const rank =
            delegate.tier === "small"
              ? (a: { model: string }, b: { model: string }) => position(b) - position(a)
              : undefined;
          const resolved = resolveModel(
            { roles: this.config.models.roles },
            role,
            new SqliteModelHealth(this.db),
            this.now,
            undefined,
            { rank },
          );
          model = resolved.model;
          if (model) {
            this.db
              .query("UPDATE steps SET model = ?, updated_at = ? WHERE plan_id = ? AND model IS NULL")
              .run(model, this.now, child.id);
          }
        }
        // The parent plan was already approved: the child is its execution detail.
        submitPlanRow(this.db, child.id, this.now);
        activatePlan(this.db, child.id, this.now);
        audit(this.db, this.now, "system", "step.delegated", "step", step.id, undefined, {
          childPlanId: child.id,
          kind: delegate.kind ?? null,
          tier: delegate.tier ?? null,
          model,
        });
        return false;
      }
      cancelPlan(this.db, child.id, this.now, "parent step was not dispatchable");
      return false;
    }

    // One run per session: never inject a second prompt while a turn is in flight.
    if (getActiveRunForSession(this.db, target.id)) return false;
    // The runtime is the second source of truth: a turn started outside Conductor
    // still counts as busy, and a prompt must wait for it to finish.
    let busy = false;
    try {
      busy = (await adapter.getSession(target.runtime_session_id)).status === "busy";
    } catch {
      // Unreadable runtime: let the send attempt surface the real error.
    }
    // Never stack a step behind a running turn: the previous work must be
    // finished and verified first, or its bugs get built upon.
    if (busy) return false;
    // A runtime known to be unreachable is not worth a failed attempt.
    if (this.health.isUnhealthy(target.runtime)) return false;
    const now = this.now;
    let lease = getActiveLease(this.db, session.id);
    if (lease && lease.expires_at <= now) {
      releaseLease(this.db, lease.id, now);
      lease = null;
    }
    if (lease && lease.owner_id !== this.ownerId) return false;
    if (!lease) {
      lease = acquireLease(this.db, {
        sessionId: session.id,
        ownerId: this.ownerId,
        ttlMs: this.config.daemon.leaseTtlMs,
        now,
      });
    }
    if (!lease) return false;

    const workspace = getWorkspace(this.db, session.workspace_id);
    const budget = this.ensureDayBudget(session.workspace_id, now);
    // The concurrency cap is per workspace, not per plan: several plans share it.
    const running = countRunningRunsForWorkspace(this.db, target.workspace_id);
    const check = checkBudget(this.db, budget.id, { concurrent: running, attempts: 1 });
    if (!check.ok) {
      enqueueOutbox(this.db, {
        topic: "budget.exhausted",
        payload: { planId: plan.id, reason: check.reason },
        dedupeKey: `budget:${plan.id}:${now}`,
        now,
      });
      return false;
    }

    const workspaceForDoc = getWorkspace(this.db, session.workspace_id);
    const planDocumentPath = workspaceForDoc
      ? this.writePlanDocument(plan, step, workspaceForDoc.root_path)
      : undefined;
    await this.applyModelRouting(step, target, now);
    const contextPressure = target.force_handoff_at !== null;
    // A repair gets one level more reasoning effort when the runtime allows it.
    if (step.status === "repairing") {
      if (this.runtime.switchModel) {
        const from = step.model_variant;
        const to = nextEffort(from);
        if (to && to !== from && step.model) {
          await this.runtime.switchModel(target.runtime_session_id, { model: step.model, variant: to });
          this.db.query("UPDATE steps SET model_variant = ? WHERE id = ?").run(to, step.id);
          audit(this.db, now, "system", "session.effort_escalated", "step", step.id, undefined, { from, to });
        }
      } else if (!step.effort_noted_at) {
        audit(this.db, now, "system", "session.effort_unsupported", "step", step.id, undefined, {});
        this.db.query("UPDATE steps SET effort_noted_at = ? WHERE id = ?").run(now, step.id);
      }
    }

    const composed = this.composeForStep(step, plan, { planDocumentPath, contextPressure });
    const span = this.tracer?.startSpan("conductor.dispatch", {
      planId: plan.id,
      stepKey: step.key,
      runtime: adapter.id,
    });
    let run: RunRow;
    try {
      run = beginStepAttempt(this.db, { stepId: step.id, sessionId: target.id, now });
    } catch {
      return false;
    }
    chargeBudget(this.db, budget.id, { attempts: 1 }, now);
    // The marker is outside the composed budget and identifies this run, so a
    // retried send can be recognized in the thread instead of duplicated.
    const canaryExpected = target.canary_pending_at
      ? parseJson<{
          goal: string;
          stepKey: string;
          acceptance: string;
          nextAction: string;
        } | null>(target.canary_expected_json, null)
      : null;
    const canary = canaryExpected ? `\n\n## Canary\n${buildCanary(canaryExpected)}` : "";
    const promptText = `${composed.text}${canary}\n\n<!-- conductor:run:${run.id} -->`;
    appendAttempt(this.db, { runId: run.id, number: run.attempt, promptHash: hashString(promptText), now });
    try {
      const handle = await adapter.sendPrompt(target.runtime_session_id, promptText, {
        idempotencyKey: run.id,
        metadata: { runId: run.id, planId: plan.id, stepId: step.id, title: `${step.key}: ${step.title}` },
      });
      markRunRunning(this.db, run.id, now);
      if (handle.deduplicated) {
        audit(this.db, now, "system", "session.prompt_deduplicated", "run", run.id, undefined, {
          runtimeRunId: handle.runtimeRunId,
        });
      }
      this.db.query("UPDATE steps SET verifier_feedback = NULL WHERE id = ?").run(step.id);
      if (contextPressure) {
        this.db.query("UPDATE sessions SET force_handoff_at = NULL, updated_at = ? WHERE id = ?").run(now, target.id);
      }
      this.metrics?.increment("runs_started");
      this.metrics?.increment("steps_dispatched");
      this.db
        .query("UPDATE attempts SET result = ?, updated_at = ? WHERE run_id = ?")
        .run(handle.runtimeRunId, now, run.id);
      this.logger.info("step dispatched", { stepId: step.id, runId: run.id, workspace: workspace?.id });
      span?.end("ok", { runId: run.id });
      return true;
    } catch (error) {
      // A refused prompt is not automatically retryable: a 401 or a bad request
      // will fail the same way three times and waste the attempts.
      const retryable = error instanceof ConductorError ? error.retryable : true;
      finishRunFailed(this.db, run.id, retryable, { error: String(error) }, now);
      if (error instanceof ConductorError && (error.details as { reauth?: boolean } | undefined)?.reauth) {
        audit(this.db, now, "system", "session.reauth_required", "session", target.id, undefined, {
          error: String(error).slice(0, 300),
        });
        this.requestApproval({
          sessionId: target.id,
          kind: "permission_reply",
          payload: { reauth: true, message: "T3 authorization expired: run `conductor t3 login --url <mcp url>`" },
          channel: this.config.approvals.channels[0] ?? "cli",
          expiresAt: now + 24 * 3_600_000,
          now,
        });
        if (this.config.auth.autoReauth) void this.autoReauthorize(target.id);
      }
      this.logger.error("dispatch failed", { stepId: step.id, error: String(error) });
      span?.end("error", { runId: run.id, error: String(error).slice(0, 200) });
      return false;
    }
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
  modelCatalog(): {
    roles: { plan: ModelSpecInput[]; execute: ModelSpecInput[]; review: ModelSpecInput[] };
    health: { model: string; failures: number; cooldown_until: number | null }[];
  } {
    return {
      roles: this.config.models.roles,
      health: this.db.query("SELECT model, failures, cooldown_until FROM model_health ORDER BY model").all() as {
        model: string;
        failures: number;
        cooldown_until: number | null;
      }[],
    };
  }

  /** Changes routing for this process. The CLI persists it to conductor.json. */
  setRoleModels(role: "plan" | "execute" | "review", models: ModelSpecInput[]): void {
    this.config.models.roles[role] = models;
  }

  /**
   * The configured catalog plus the live runtime catalog when a source exists.
   * `live` is additive: existing callers still read `roles` and `health`.
   */
  async modelCatalogWithLive(): Promise<{
    roles: { plan: ModelSpecInput[]; execute: ModelSpecInput[]; review: ModelSpecInput[] };
    health: { model: string; failures: number; cooldown_until: number | null }[];
    runtimeModel: string | null;
    live: { available: boolean; source: string; models: ModelCatalogEntry[]; error?: string };
  }> {
    const base = this.modelCatalog();
    const runtimeModel = this.config.runtime.t3code?.model ?? null;
    if (!this.modelCatalogSource) {
      return {
        ...base,
        runtimeModel,
        live: { available: false, source: "none", models: [], error: "no model catalog source configured" },
      };
    }
    try {
      const models = await this.modelCatalogSource.list();
      return {
        ...base,
        runtimeModel,
        live: { available: models.length > 0, source: this.modelCatalogSource.name, models },
      };
    } catch (error) {
      return {
        ...base,
        runtimeModel,
        live: {
          available: false,
          source: this.modelCatalogSource.name,
          models: [],
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  private async liveModels(): Promise<ModelCatalogEntry[] | null> {
    if (!this.modelCatalogSource) return null;
    try {
      return await this.modelCatalogSource.list();
    } catch {
      return null;
    }
  }

  /** Checks one reference against the live catalog, including its variant. */
  async validateModel(
    model: string,
    variant?: string,
  ): Promise<{
    valid: boolean;
    id: string;
    label: string;
    context?: number;
    variants: string[];
    reason: string | null;
    closest: string[];
  }> {
    const spec = parseModelSpec(variant ? { model, variant } : model);
    const models = await this.liveModels();
    if (!models) {
      return {
        valid: false,
        id: spec.model,
        label: spec.model,
        variants: [],
        reason: "model catalog unavailable",
        closest: [],
      };
    }
    const entry = models.find((candidate) => candidate.id === spec.model || candidate.model === spec.model);
    if (!entry) {
      return {
        valid: false,
        id: spec.model,
        label: spec.model,
        variants: [],
        reason: `unknown model: ${spec.model}`,
        closest: closestModels(spec.model, models),
      };
    }
    if (spec.variant && !entry.variants.includes(spec.variant)) {
      return {
        valid: false,
        id: entry.id,
        label: entry.label,
        context: entry.context,
        variants: entry.variants,
        reason: `variant ${spec.variant} is not offered by ${entry.label}`,
        closest: [],
      };
    }
    return {
      valid: true,
      id: entry.id,
      label: entry.label,
      context: entry.context,
      variants: entry.variants,
      reason: null,
      closest: [],
    };
  }

  /**
   * Validates and persists a model change. With no configPath it only mutates
   * this process, which keeps the original in-memory tool behaviour.
   */
  async setModels(input: {
    role?: ModelRole;
    models?: ModelSpecInput[];
    runtimeModel?: string;
    allowSubq?: boolean;
    actor?: string;
    approvalToken?: string;
  }): Promise<Awaited<ReturnType<Conductor["modelCatalogWithLive"]>>> {
    const role = input.role;
    const models = input.models;
    if (role && !["plan", "execute", "review"].includes(role)) {
      throw new ConductorError("invalid_input", `unknown role: ${role}`);
    }
    if (role && (!models || models.length === 0)) {
      throw new ConductorError("invalid_input", "models must be a non-empty array");
    }
    if (!role && !input.runtimeModel) {
      throw new ConductorError(
        "invalid_input",
        models ? "role is required when models is set" : "pass role/models or runtimeModel",
      );
    }
    const requested = [...(models ?? []), ...(input.runtimeModel ? [input.runtimeModel] : [])];
    for (const candidate of requested) {
      const spec = parseModelSpec(candidate);
      if (!input.allowSubq && /subq|savant/i.test(spec.model)) {
        throw new ConductorError("policy_denied", `SubQ is not allowed without allowSubq: ${spec.model}`);
      }
    }

    if (this.configPath) {
      for (const candidate of requested) {
        const spec = parseModelSpec(candidate);
        const check = await this.validateModel(spec.model, spec.variant);
        if (!check.valid) {
          throw new ConductorError("invalid_input", check.reason ?? `invalid model: ${spec.model}`, check);
        }
      }
      this.requireDestructiveToken(input.approvalToken, ["destructive_action"], {
        payload: {
          tool: "conductor_models_set",
          role: role ?? null,
          models: models ?? null,
          runtimeModel: input.runtimeModel ?? null,
        },
      });

      type ConfigShape = {
        models?: { roles?: Record<string, ModelSpecInput[]> };
        runtime?: { t3code?: { model?: string } };
      } & Record<string, unknown>;
      const before = JSON.parse(readFileSync(this.configPath, "utf8")) as ConfigShape;
      const next = structuredClone(before);
      if (role && models) {
        next.models = next.models ?? {};
        next.models.roles = next.models.roles ?? {};
        next.models.roles[role] = models;
      }
      if (input.runtimeModel) {
        next.runtime = next.runtime ?? {};
        next.runtime.t3code = next.runtime.t3code ?? {};
        next.runtime.t3code.model = input.runtimeModel;
      }
      writeJsonAtomic(this.configPath, next);
      if (role && models) this.config.models.roles[role] = models;
      if (input.runtimeModel && this.config.runtime.t3code) {
        this.config.runtime.t3code.model = input.runtimeModel;
      }
      audit(this.db, this.now, input.actor ?? "mcp", "models.changed", "config", this.configPath, before, next);
      return this.modelCatalogWithLive();
    }

    if (role && models) this.setRoleModels(role, models);
    if (input.runtimeModel && this.config.runtime.t3code) {
      this.config.runtime.t3code.model = input.runtimeModel;
    }
    return this.modelCatalogWithLive();
  }

  /**
   * Prices a finished run's token usage: the ledger gets the dollars, the day
   * budget gets the tokens. Unknown models and missing usage are no-ops.
   */
  private settleRunUsage(runId: string, now: number): void {
    const run = getRun(this.db, runId);
    if (!run?.token_usage_json) return;
    const step = getStep(this.db, run.step_id);
    const session = getSession(this.db, run.session_id);
    if (!step || !session) return;
    const usage = parseJson<Record<string, unknown>>(run.token_usage_json, {});
    const tokens = readUsage(usage);
    const total = tokens.input + tokens.output;
    if (total === 0) return;
    const cost = modelCost(step.model ?? "", usage, this.config.models.prices);
    const minutes = run.started_at && run.ended_at ? Math.ceil((run.ended_at - run.started_at) / 60_000) : 0;
    const budget = this.ensureDayBudget(session.workspace_id, now);
    chargeBudget(this.db, budget.id, { tokens: total, minutes }, now);
    recordBudgetLedger(this.db, { budgetId: budget.id, runId, tokens: total, minutes, cost, now });
  }

  /** Lets an agent change the model of its own session mid-run. */
  async switchSessionModel(sessionId: string, spec: ModelTarget): Promise<void> {
    const session = getSession(this.db, sessionId);
    if (!session) throw new ConductorError("not_found", `session ${sessionId}`);
    if (!this.runtime.switchModel) {
      throw new ConductorError("policy_denied", "this runtime cannot switch models");
    }
    await this.runtime.switchModel(session.runtime_session_id, spec);
    this.recordModelSuccess(spec.model, this.now);
    audit(this.db, this.now, "system", "session.model_switched", "session", session.id, undefined, spec);
  }

  /** Workspace files with uncommitted changes, used to attribute failures. */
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
    const cooldown = now + this.config.models.cooldownMs;
    this.db
      .query(
        `INSERT INTO model_health (model, failures, cooldown_until, updated_at) VALUES (?, 1, ?, ?)
         ON CONFLICT(model) DO UPDATE SET failures = failures + 1, cooldown_until = ?, updated_at = ?`,
      )
      .run(model, cooldown, now, cooldown, now);
  }

  recordModelSuccess(model: string, now: number): void {
    this.db
      .query(
        `INSERT INTO model_health (model, failures, cooldown_until, updated_at) VALUES (?, 0, NULL, ?)
         ON CONFLICT(model) DO UPDATE SET failures = 0, cooldown_until = NULL, updated_at = ?`,
      )
      .run(model, now, now);
  }

  /**
   * Picks the model for a step: an explicit step model first, then the healthy
   * candidates for the step's role. A candidate that refuses to switch is
   * cooled down and the next one is tried, so one dead model never blocks work.
   */
  async applyModelRouting(step: StepRow, session: SessionRow, now: number): Promise<string | null> {
    const catalog = this.config.models.roles;
    const hasCatalog = catalog.plan.length + catalog.execute.length + catalog.review.length > 0;
    if (!hasCatalog) {
      if (!step.model) return null;
      if (this.runtime.switchModel) {
        await this.runtime.switchModel(session.runtime_session_id, { model: step.model });
        audit(this.db, now, "system", "session.model_switched", "session", session.id, undefined, {
          model: step.model,
        });
      } else {
        audit(this.db, now, "system", "session.model_unsupported", "session", session.id, undefined, {
          model: step.model,
        });
      }
      return step.model;
    }

    const role = inferRole(step);
    const health = new SqliteModelHealth(this.db);
    let requested = step.model ?? undefined;
    for (;;) {
      const prices = this.config.models.prices;
      const rank =
        role === "execute" && this.config.policy.preferCheapExecution && Object.keys(prices).length > 0
          ? (a: { model: string }, b: { model: string }) =>
              estimatedCost(a.model, prices) - estimatedCost(b.model, prices)
          : undefined;
      const resolved = resolveModel({ roles: catalog }, role, health, now, requested, { rank });
      if (!resolved.model) {
        audit(this.db, now, "system", "session.model_exhausted", "session", session.id, undefined, {
          role,
          skipped: resolved.skipped,
        });
        return null;
      }
      if (!this.runtime.switchModel) {
        audit(this.db, now, "system", "session.model_unsupported", "session", session.id, undefined, {
          model: resolved.model,
        });
        return resolved.model;
      }
      try {
        await this.runtime.switchModel(session.runtime_session_id, resolved.spec ?? { model: resolved.model });
        this.recordModelSuccess(resolved.model, now);
        // The step now runs on this model, so cost accounting can price it.
        this.db
          .query("UPDATE steps SET model = ?, model_variant = ?, updated_at = ? WHERE id = ?")
          .run(resolved.model, resolved.spec?.variant ?? null, now, step.id);
        audit(this.db, now, "system", "session.model_selected", "session", session.id, undefined, {
          model: resolved.model,
          role,
          skipped: resolved.skipped,
        });
        return resolved.model;
      } catch (error) {
        this.recordModelFailure(resolved.model, now);
        audit(this.db, now, "system", "session.model_failed", "session", session.id, undefined, {
          model: resolved.model,
          role,
          error: String(error),
        });
        requested = undefined;
      }
    }
  }

  private ensureDayBudget(workspaceId: string, now: number): ReturnType<typeof ensureBudget> {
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
    const sessions = this.db
      .query(
        `SELECT s.* FROM sessions s
         WHERE s.attached_at IS NOT NULL AND s.detached_at IS NULL
           AND EXISTS (SELECT 1 FROM plans p WHERE p.session_id = s.id AND p.status = 'active')`,
      )
      .all() as SessionRow[];
    const ratio = this.config.continuation.contextPressureRatio;
    const now = this.now;
    let flagged = 0;
    for (const session of sessions) {
      // A runtime may expose no usage source (the T3 CLI does not). Compaction
      // still runs on degradation signals; only the fill-based handoff below
      // needs a measured limit.
      let usage: { tokens: number; limit?: number } | null = null;
      if (this.runtime.contextUsage) {
        try {
          usage = await this.runtime.contextUsage(session.runtime_session_id);
        } catch {
          continue;
        }
      }
      if (this.config.compaction.enabled) {
        const decision = decideCompaction(
          this.pressureSignals(session, usage ?? { tokens: 0, limit: 0 }, now),
          this.config.compaction,
        );
        if (decision.compact && (await this.compactSession(session, now, decision.reasons))) flagged++;
      }
      if (!usage?.limit || usage.limit <= 0) continue;
      const measured = usage.tokens / usage.limit;
      if (session.force_handoff_at !== null) continue;
      if (measured < ratio) continue;
      this.db.query("UPDATE sessions SET force_handoff_at = ?, updated_at = ? WHERE id = ?").run(now, now, session.id);
      audit(this.db, now, "system", "session.context_pressure", "session", session.id, undefined, {
        tokens: usage.tokens,
        limit: usage.limit,
        ratio,
      });
      flagged++;
    }
    return flagged;
  }

  /**
   * A finished plan that came from a task reports back once. The outbox dedupe
   * key makes it idempotent, and a failed report only retries the delivery.
   */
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

  /** The evidence the compaction decision is made from. */
  pressureSignals(session: SessionRow, usage: { tokens: number; limit?: number }, now: number): PressureSignals {
    const limit = usage.limit ?? 0;
    const fillRatio = limit > 0 ? usage.tokens / limit : 0;
    const runs = this.db
      .query(
        "SELECT status, started_at, ended_at, token_usage_json, summary FROM runs WHERE session_id = ? ORDER BY created_at DESC LIMIT 12",
      )
      .all(session.id) as Pick<RunRow, "status" | "started_at" | "ended_at" | "token_usage_json" | "summary">[];
    const durations = runs
      .filter((run) => run.started_at !== null && run.ended_at !== null)
      .map((run) => run.ended_at! - run.started_at!);
    const median = (values: number[]): number => {
      if (values.length === 0) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
    };
    const recent = median(durations.slice(0, 5));
    const baseline = median(durations.slice(5, 10));
    const latencyFactor = recent > 0 && baseline > 0 ? recent / baseline : 1;
    const hourAgo = now - 3_600_000;
    const failuresLastHour = runs.filter((run) => run.status === "failed" && (run.ended_at ?? 0) >= hourAgo).length;
    const resets = runs.filter((run) => /ECONNRESET|socket|provider error|connection/i.test(run.summary ?? "")).length;
    const growth = runs
      .filter((run) => run.token_usage_json)
      .slice(0, 5)
      .map((run) => {
        const tokens = readUsage(parseJson<Record<string, unknown>>(run.token_usage_json!, {}));
        return tokens.input + tokens.output;
      });
    const averageGrowth = growth.length > 0 ? growth.reduce((sum, value) => sum + value, 0) / growth.length : 0;
    const openStep = this.db
      .query(
        `SELECT s.attempt_count FROM steps s JOIN plans p ON p.id = s.plan_id
         WHERE p.session_id = ? AND p.status = 'active' AND s.status IN ('running','repairing','verifying','ready')
         ORDER BY s.created_at LIMIT 1`,
      )
      .get(session.id) as { attempt_count: number } | null;
    const lastCompacted = this.db
      .query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'session.compacted' AND entity_id = ?")
      .get(session.id) as { at: number | null };
    const lastCanaryFailure = this.db
      .query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'session.canary_failed' AND entity_id = ?")
      .get(session.id) as { at: number | null };
    return {
      fillRatio,
      projectedRatio: limit > 0 ? (usage.tokens + averageGrowth) / limit : 0,
      fillUnknown: limit <= 0,
      latencyFactor,
      failuresLastHour,
      resets,
      repairs: Math.max(0, (openStep?.attempt_count ?? 1) - 1),
      canaryFailed:
        lastCanaryFailure.at !== null && (lastCompacted.at === null || lastCanaryFailure.at > lastCompacted.at),
      minutesSinceLastCompaction: lastCompacted.at === null ? null : (now - lastCompacted.at) / 60_000,
    };
  }

  async compactSession(session: SessionRow, now = this.now, reasons: string[] = []): Promise<boolean> {
    if (getActiveRunForSession(this.db, session.id)) return false;
    const projection = projectSession(this.db, session.id, {
      keepRecentItems: this.config.compaction.keepRecentItems,
      toolResultMaxChars: this.config.compaction.toolResultMaxChars,
      proseTokens: this.config.compaction.proseTokens,
      maxSummaryPasses: this.config.compaction.maxSummaryPasses,
    });
    // Nothing gained is a no-op, not a fake compaction.
    if (projection.toolResultsCleared === 0 && projection.tokensAfter >= projection.tokensBefore) return false;
    const dir = join(this.workspaceRoot, ".conductor", "artifacts");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${session.id}-${now}.json`);
    const content = JSON.stringify({ sessionId: session.id, ...projection }, null, 2);
    writeFileSync(path, content);
    recordArtifact(this.db, {
      kind: "compaction",
      path,
      bytes: content.length,
      sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
      now,
    });
    const adapter = this.runtimes[session.runtime] ?? this.runtime;
    let compactPath: "projected" | "runtimeCompact" | "native" = "projected";
    if (this.config.compaction.strategy === "runtime" && adapter.compact) {
      const native = adapter.capabilities().nativeCompaction === true;
      try {
        await adapter.compact(session.runtime_session_id);
        compactPath = native ? "native" : "runtimeCompact";
        if (native) {
          audit(this.db, now, "system", "session.native_compaction", "session", session.id);
        }
      } catch (error) {
        this.logger.warn("runtime compaction failed", { error: String(error) });
      }
    }
    audit(this.db, now, "system", "session.compacted", "session", session.id, undefined, {
      tokensBefore: projection.tokensBefore,
      tokensAfter: projection.tokensAfter,
      toolResultsCleared: projection.toolResultsCleared,
      pass: projection.pass,
      reasons,
      path: compactPath,
    });
    const planRow = this.db
      .query("SELECT id FROM plans WHERE session_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
      .get(session.id) as { id: string } | null;
    const expected = this.config.compaction.canary && planRow ? expectedCanary(this.db, planRow.id) : null;
    this.db
      .query(
        "UPDATE sessions SET force_handoff_at = ?, canary_pending_at = ?, canary_expected_json = ?, updated_at = ? WHERE id = ?",
      )
      .run(now, expected ? now : null, expected ? JSON.stringify(expected) : null, now, session.id);
    return true;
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
    const now = this.now;
    const expired = expireLeases(this.db, now);
    const running = listRuns(this.db, "running");
    for (const run of running) {
      finishRunUncertain(this.db, run.id, now);
      this.metrics?.increment("runs_uncertain");
    }
    const queued = listRuns(this.db, "queued");
    for (const run of queued) {
      finishRunCancelled(this.db, run.id, now);
    }
    const rematerialized = await this.rematerializeLostSessions();
    const recoveredOutbox = recoverOutbox(this.db, now);
    this.db.query("UPDATE events SET status = 'pending', updated_at = ? WHERE status = 'processing'").run(now);
    const expiredApprovals = expireApprovals(this.db, now);
    for (const plan of listPlans(this.db)) {
      if (plan.status === "active") refreshReadySteps(this.db, plan.id, now);
    }
    this.logger.info("recovery complete", {
      expiredLeases: expired.length,
      uncertainRuns: running.length,
      cancelledRuns: queued.length,
      rematerialized: rematerialized.replaced,
      paused: rematerialized.paused,
      recoveredOutbox,
    });
    return {
      expiredLeases: expired.length,
      uncertainRuns: running.length,
      cancelledRuns: queued.length,
      recoveredOutbox,
      expiredApprovals,
    };
  }

  /** Resolve an uncertain run only with runtime evidence: idle means it is over. */
  async reconcileUncertain(maxAgeMs = this.config.tuning.uncertainReconcileMs): Promise<number> {
    const now = this.now;
    const rows = this.db
      .query("SELECT * FROM runs WHERE status = 'uncertain' AND updated_at <= ?")
      .all(now - maxAgeMs) as RunRow[];
    let reconciled = 0;
    for (const run of rows) {
      const session = getSession(this.db, run.session_id);
      if (!session) continue;
      let status: string;
      try {
        status = (await this.runtime.getSession(session.runtime_session_id)).status;
      } catch {
        continue;
      }
      if (status !== "idle") continue;
      finishRunCancelled(this.db, run.id, now);
      reconciled++;
    }
    return reconciled;
  }

  /**
   * A run marked running whose turn actually died would block the plan forever.
   * Only the runtime can say whether the turn is still alive, so ask it: busy
   * keeps the run, idle marks it uncertain (never succeeded), unknown leaves it.
   */
  async reconcileStaleRuns(maxIdleMs = this.config.daemon.staleRunMs): Promise<number> {
    const now = this.now;
    const rows = this.db
      .query(`SELECT r.* FROM runs r WHERE r.status = 'running' AND r.started_at IS NOT NULL AND r.started_at <= ?`)
      .all(now - maxIdleMs) as RunRow[];
    let reconciled = 0;
    for (const run of rows) {
      const session = getSession(this.db, run.session_id);
      if (!session) continue;
      let status: string;
      try {
        status = (await this.runtime.getSession(session.runtime_session_id)).status;
      } catch (error) {
        this.logger.warn("stale run check failed", { runId: run.id, error: String(error) });
        continue;
      }
      if (status !== "idle") continue;
      finishRunUncertain(this.db, run.id, now);
      this.metrics?.increment("runs_uncertain");
      reconciled++;
    }
    return reconciled;
  }

  /**
   * A hung runtime turn reports "busy" forever, so the stale check cannot help.
   * After maxRunMs the run is interrupted and failed, and the step repairs.
   */
  async reapTimedOutRuns(maxRunMs = this.config.daemon.maxRunMs): Promise<number> {
    if (!maxRunMs) return 0;
    const now = this.now;
    const rows = this.db
      .query("SELECT * FROM runs WHERE status = 'running' AND started_at IS NOT NULL AND started_at <= ?")
      .all(now - maxRunMs) as RunRow[];
    let reaped = 0;
    for (const run of rows) {
      const session = getSession(this.db, run.session_id);
      if (!session) continue;
      const adapter = this.runtimes[session.runtime] ?? this.runtime;
      try {
        await adapter.interrupt(session.runtime_session_id);
      } catch (error) {
        this.logger.warn("could not interrupt a timed out run", { runId: run.id, error: String(error) });
      }
      finishRunFailed(this.db, run.id, true, { error: `run exceeded ${maxRunMs}ms and was interrupted` }, now);
      audit(this.db, now, "system", "run.timed_out", "run", run.id, undefined, { maxRunMs });
      this.metrics?.increment("runs_timed_out");
      reaped++;
    }
    return reaped;
  }

  /**
   * A hung turn keeps reporting "running", so status alone cannot tell it from
   * a long build. The runtime's last-activity time can: no activity for
   * stallMs means the turn is dead, so interrupt it and let the step repair.
   */
  async reapStalledRuns(stallMs = this.config.daemon.stallMs): Promise<number> {
    if (!stallMs) return 0;
    const now = this.now;
    const rows = this.db
      .query("SELECT * FROM runs WHERE status = 'running' AND started_at IS NOT NULL AND started_at <= ?")
      .all(now - stallMs) as RunRow[];
    let reaped = 0;
    for (const run of rows) {
      const session = getSession(this.db, run.session_id);
      if (!session) continue;
      const adapter = this.runtimes[session.runtime] ?? this.runtime;
      if (!adapter.activity) continue;
      let last: number | null;
      try {
        last = await adapter.activity(session.runtime_session_id);
      } catch {
        continue;
      }
      if (last === null || now - last < stallMs) continue;
      try {
        await adapter.interrupt(session.runtime_session_id);
      } catch (error) {
        this.logger.warn("could not interrupt a stalled run", { runId: run.id, error: String(error) });
      }
      finishRunFailed(this.db, run.id, true, { error: `no activity for ${stallMs}ms; interrupted` }, now);
      audit(this.db, now, "system", "run.stalled", "run", run.id, undefined, { stallMs, lastActivityAt: last });
      this.metrics?.increment("runs_stalled");
      reaped++;
    }
    return reaped;
  }

  /**
   * Spawns an independent reviewer. It runs in a fresh runtime session when the
   * adapter can create one, so the review does not share the builder's context.
   */
  private async spawnVerifier(
    step: StepRow,
    plan: PlanRow,
    session: SessionRow,
    workspace: { id: string; root_path: string },
    now: number,
  ): Promise<void> {
    const config = parseJson<{ rubric: string; maxAttempts?: number }>(step.verifier_json, { rubric: "" });
    const adapter = this.runtimes[session.runtime] ?? this.runtime;
    let verifierSession = session;
    if (adapter.createSession) {
      try {
        const created = await adapter.createSession(
          { id: workspace.id, rootPath: workspace.root_path },
          { title: `Verifier: ${step.title}`, message: "Reply with exactly: ready" },
        );
        verifierSession = upsertSession(this.db, {
          workspaceId: workspace.id,
          runtime: adapter.id,
          runtimeSessionId: created.id,
          now,
        });
        markSessionAttached(this.db, verifierSession.id, now);
      } catch (error) {
        this.logger.warn("could not create a verifier session; using the parent session", {
          error: String(error),
        });
      }
    }
    const verdictPath = `${VERDICT_DIR}/${step.id}.json`;
    const designSections = designReviewSections(config.rubric, this.config.policy.requireDesignReview);
    // A design review needs a finding for every section, enforced by the
    // verdict command itself, not by hoping the reviewer is thorough.
    const verdictCommand =
      designSections.length > 0
        ? `bun -e 'const v = require(process.cwd() + "/${verdictPath}"); const need = ${JSON.stringify(designSections)}; const miss = need.filter((k) => !v.findings || !v.findings[k]); process.exit(v.pass && miss.length === 0 ? 0 : 1)'`
        : `bun -e 'const v = require(process.cwd() + "/${verdictPath}"); process.exit(v.pass ? 0 : 1)'`;
    const child = createPlanRow(this.db, {
      sessionId: verifierSession.id,
      title: `Verify: ${step.title}`,
      goal: `Independent review of step ${step.key}: ${config.rubric}`,
      steps: [
        {
          key: "verdict",
          title: "Independent review",
          description: [
            `You are reviewing the work for step ${step.key} (${step.title}). You did not write it; judge it strictly.`,
            `Rubric: ${config.rubric}`,
            `Write ${verdictPath} as {"pass": boolean, "reasons": string[]${
              designSections.length > 0 ? ', "findings": { "<section>": string }' : ""
            }}.`,
            "Pass only if the rubric is genuinely met. Give concrete reasons for a rejection.",
            ...(designSections.length > 0
              ? [`Design review sections, one finding each: ${designSections.join(", ")}.`]
              : []),
          ].join("\n"),
          acceptance: [{ kind: "command", command: verdictCommand }],
          maxAttempts: config.maxAttempts ?? 1,
        },
      ],
      parentPlanId: plan.id,
      parentStepId: step.id,
      author: "verifier",
      now,
    });
    submitPlanRow(this.db, child.id, now);
    activatePlan(this.db, child.id, now);
    // The parent waits in `running` while the verifier owns the outcome;
    // leaving it in `verifying` would re-verify it and mark it done.
    this.db
      .query(
        "UPDATE steps SET status = 'running', verifier_plan_id = ?, updated_at = ? WHERE id = ? AND verifier_plan_id IS NULL",
      )
      .run(child.id, now, step.id);
    audit(this.db, now, "system", "step.verifier_spawned", "step", step.id, undefined, {
      verifierPlanId: child.id,
      sessionId: verifierSession.id,
    });
  }

  private readVerdictReasons(stepId: string): string {
    const step = getStep(this.db, stepId);
    const plan = step ? getPlan(this.db, step.plan_id) : null;
    const session = plan ? getSession(this.db, plan.session_id) : null;
    const workspace = session ? getWorkspace(this.db, session.workspace_id) : null;
    if (!workspace) return "the independent review failed";
    try {
      const path = resolveInside(workspace.root_path, `${VERDICT_DIR}/${stepId}.json`);
      const verdict = parseJson<{ reasons?: string[] }>(readFileSync(path, "utf8"), {});
      return (verdict.reasons ?? []).join("; ").slice(0, 1000) || "the independent review returned no reasons";
    } catch {
      return "the independent review failed without a readable verdict";
    }
  }

  /**
   * A delegate step waits on its child plan without holding a runtime turn.
   * Child done promotes the parent to verifying, child failed repairs it.
   */
  advanceDelegations(now = this.now): number {
    const rows = this.db
      .query(
        `SELECT s.id AS step_id, s.plan_id, s.attempt_count, s.max_attempts, p.status AS child_status
         FROM steps s JOIN plans p ON p.id = s.child_plan_id
         WHERE s.status = 'running'`,
      )
      .all() as {
      step_id: string;
      plan_id: string;
      attempt_count: number;
      max_attempts: number;
      child_status: string;
    }[];
    let advanced = 0;
    // Verifier children: done means the parent passes, a blocked verdict repairs it.
    const verifierRows = this.db
      .query(
        `SELECT s.id AS step_id, s.plan_id, s.attempt_count, s.max_attempts, p.status AS child_status
         FROM steps s JOIN plans p ON p.id = s.verifier_plan_id WHERE s.status = 'running'`,
      )
      .all() as {
      step_id: string;
      plan_id: string;
      attempt_count: number;
      max_attempts: number;
      child_status: string;
    }[];
    for (const row of verifierRows) {
      if (row.child_status === "done") {
        const changed = this.db
          .query("UPDATE steps SET status = 'done', updated_at = ? WHERE id = ? AND status = 'running'")
          .run(now, row.step_id).changes;
        if (changed === 1) {
          refreshReadySteps(this.db, row.plan_id, now);
          evaluatePlan(this.db, row.plan_id, now);
        }
        advanced += changed;
      } else if (row.child_status === "blocked" || row.child_status === "cancelled") {
        const next = row.attempt_count < row.max_attempts ? "repairing" : "blocked";
        const reasons = this.readVerdictReasons(row.step_id);
        // Clear the verifier link so a repaired attempt gets a fresh review.
        const changed = this.db
          .query(
            "UPDATE steps SET status = ?, verifier_feedback = ?, verifier_plan_id = NULL, updated_at = ? WHERE id = ? AND status = 'running'",
          )
          .run(next, reasons, now, row.step_id).changes;
        if (changed === 1 && next === "blocked") evaluatePlan(this.db, row.plan_id, now);
        advanced += changed;
      }
    }
    for (const row of rows) {
      if (row.child_status === "done") {
        advanced += this.db
          .query("UPDATE steps SET status = 'verifying', updated_at = ? WHERE id = ? AND status = 'running'")
          .run(now, row.step_id).changes;
      } else if (row.child_status === "blocked" || row.child_status === "cancelled") {
        const next = row.attempt_count < row.max_attempts ? "repairing" : "blocked";
        const changed = this.db
          .query("UPDATE steps SET status = ?, updated_at = ? WHERE id = ? AND status = 'running'")
          .run(next, now, row.step_id).changes;
        if (changed === 1 && next === "blocked") evaluatePlan(this.db, row.plan_id, now);
        advanced += changed;
      } else {
        continue;
      }
      // The child is terminal: its session goes back to the pool.
      if (this.config.pool.maxIdle > 0) {
        const parentStep = getStep(this.db, row.step_id);
        const childPlan = parentStep?.child_plan_id ? getPlan(this.db, parentStep.child_plan_id) : null;
        const delegate = parseJson<{ kind?: "explore" | "review" | "implement" | "test" } | null>(
          parentStep?.delegate_json ?? "null",
          null,
        );
        if (childPlan) {
          this.pool.release({ id: childPlan.session_id, role: delegate?.kind ? kindRole(delegate.kind) : "execute" });
        }
      }
    }
    return advanced;
  }

  /** A step left running with no live run goes back to repair (or blocks). */
  reconcileOrphanedSteps(): number {
    const now = this.now;
    const steps = this.db
      .query(
        // A delegated step waits on its child plan and is legitimately runless.
        `SELECT s.* FROM steps s WHERE s.status = 'running' AND s.child_plan_id IS NULL AND s.verifier_plan_id IS NULL AND NOT EXISTS (
           SELECT 1 FROM runs r WHERE r.step_id = s.id AND r.status IN ('queued','running','uncertain'))`,
      )
      .all() as StepRow[];
    let reconciled = 0;
    for (const step of steps) {
      const next = step.attempt_count < step.max_attempts ? "repairing" : "blocked";
      const changed = this.db
        .query("UPDATE steps SET status = ?, updated_at = ? WHERE id = ? AND status = 'running'")
        .run(next, now, step.id).changes;
      if (changed === 1) {
        reconciled++;
        if (next === "blocked") evaluatePlan(this.db, step.plan_id, now);
      }
    }
    return reconciled;
  }

  /**
   * A plan whose runtime session is gone cannot make progress. The runtime is
   * the only judge of "gone", so a live session is never touched. Under policy
   * the session is replaced in place; otherwise the plan pauses with a reason.
   */
  async rematerializeLostSessions(): Promise<{ replaced: number; paused: number }> {
    const now = this.now;
    let replaced = 0;
    let paused = 0;
    for (const plan of listPlans(this.db, "active")) {
      const session = getSession(this.db, plan.session_id);
      if (!session?.attached_at || session.detached_at) continue;
      try {
        await this.runtime.getSession(session.runtime_session_id);
        continue; // live, never replace
      } catch (error) {
        if (!(error instanceof ConductorError) || error.code !== "not_found") continue;
      }
      if (!this.config.policy.rematerializeSession || !this.runtime.createSession) {
        pausePlan(this.db, plan.id, now, "runtime session lost");
        paused++;
        continue;
      }
      const workspace = getWorkspace(this.db, session.workspace_id);
      if (!workspace) continue;
      const replacement = await this.runtime.createSession(
        { id: workspace.id, rootPath: workspace.root_path },
        {
          title: `Conductor reattach: ${plan.title}`,
          message: `Read .conductor/plans/${plan.id}.md and reply with exactly: ready`,
        },
      );
      this.db
        .query("UPDATE sessions SET runtime_session_id = ?, updated_at = ? WHERE id = ?")
        .run(replacement.id, now, session.id);
      const lease = getActiveLease(this.db, session.id);
      if (lease) {
        this.db.query("UPDATE leases SET released_at = ?, updated_at = ? WHERE id = ?").run(now, now, lease.id);
      }
      acquireLease(this.db, {
        sessionId: session.id,
        ownerId: this.ownerId,
        ttlMs: this.config.daemon.leaseTtlMs,
        now,
      });
      audit(
        this.db,
        now,
        "system",
        "session.rematerialized",
        "session",
        session.id,
        {
          runtimeSessionId: session.runtime_session_id,
        },
        { runtimeSessionId: replacement.id, planId: plan.id },
      );
      replaced++;
    }
    return { replaced, paused };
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

// Helpers that keep the run transitions in one place.

function finishRunSucceeded(db: Database, runId: string, payload: Record<string, unknown>, now: number): void {
  finishRun(db, runId, "succeeded", {
    now,
    summary: typeof payload.summary === "string" ? payload.summary : "turn completed",
    tokenUsage: payload.usage,
  });
}

function finishRunFailed(
  db: Database,
  runId: string,
  retryable: boolean,
  payload: Record<string, unknown>,
  now: number,
): void {
  finishRun(db, runId, "failed", {
    now,
    retryable,
    summary:
      typeof payload.error === "string"
        ? payload.error
        : typeof payload.summary === "string"
          ? payload.summary
          : "run failed",
    failure: payload,
  });
}

function finishRunUncertain(db: Database, runId: string, now: number): void {
  finishRun(db, runId, "uncertain", { now });
}

function finishRunCancelled(db: Database, runId: string, now: number): void {
  finishRun(db, runId, "cancelled", { now });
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
