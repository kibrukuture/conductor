import { readFileSync, writeFileSync } from "node:fs";
import { assertType, ConductorError, isRecord, parseJson } from "#src/shared/core.ts";

export interface BudgetLimits {
  maxTokens?: number;
  maxMinutes?: number;
  maxAttempts?: number;
  maxConcurrent?: number;
}

/** The recorded transport decision: explicit, else inferred from mcpUrl. */
export function t3Transport(config: ConductorConfig): "cli" | "mcp" {
  const t3 = config.runtime.t3code;
  return t3?.transport ?? (t3?.mcpUrl ? "mcp" : "cli");
}

export interface ConductorConfig {
  workspaceRoot?: string;
  databasePath?: string;
  /** Named databases served by one process: name to SQLite path. */
  databases: Record<string, string>;
  runtime: {
    id: "opencode" | "t3code" | "generic-http";
    baseUrl?: string;
    token?: string;
    t3code?: {
      enabled: boolean;
      /** How Conductor reaches T3: the CLI (chosen default) or MCP over HTTP. */
      transport?: "cli" | "mcp";
      mcpUrl?: string;
      projectId?: string;
      projectPath?: string;
      bin?: string;
      baseDir?: string;
      provider?: string;
      model?: string;
      runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
    };
  };
  integrations: Record<string, { enabled: boolean; options?: Record<string, unknown>; writeBack?: boolean }>;
  classifier: { askThreshold: number; proposeThreshold: number; version?: string };
  budgets: { workspace?: BudgetLimits; plan?: BudgetLimits; day?: BudgetLimits };
  approvals: {
    channels: string[];
    planExpiryMinutes: number;
    permissionExpiryMinutes: number;
    mergeExpiryMinutes: number;
    /** HTTP channel target (a Slack workflow, a relay, any JSON endpoint). */
    httpUrl?: string;
    httpToken?: string;
    /** T3 thread that receives approval messages for the t3 channel. */
    t3ThreadId?: string;
    /** Accept signed Slack interactive callbacks at /webhooks/slack/interactive. */
    slackInteractive?: boolean;
    slackToken?: string;
    slackChannel?: string;
  };
  /**
   * `deliberate` asks the agent to plan before editing and review after.
   * `auto` picks deliberate for code-changing plans and concise otherwise.
   */
  prompt: { tokenBudget: number; profile: "concise" | "deliberate" | "auto" };
  metrics: { enabled: boolean; endpoint?: string; apiKey?: string; flushMs: number };
  /**
   * Role catalog for model routing. Each role is an ordered list of model ids;
   * a model that fails is cooled down and the next candidate is used.
   */
  models: {
    roles: {
      plan: (string | { model: string; provider?: string; instanceId?: string; variant?: string })[];
      execute: (string | { model: string; provider?: string; instanceId?: string; variant?: string })[];
      review: (string | { model: string; provider?: string; instanceId?: string; variant?: string })[];
    };
    cooldownMs: number;
    /** Dollars per million tokens, per model id. */
    prices: Record<string, { inputPerMTok: number; outputPerMTok: number }>;
  };
  /** `plan` sounds when a plan finishes, `turn` sounds on every run too. */
  notifications: { sound: "none" | "turn" | "plan" };
  policy: {
    autoAcceptPlans: boolean;
    blockPlanOnBlockedStep: boolean;
    /** ask: surface every permission. safe: auto-approve low-risk, ask for the rest. all: approve everything not hard-blocked. */
    permissionMode: "ask" | "safe" | "all";
    /** Replace a runtime session that no longer exists instead of pausing the plan. */
    rematerializeSession: boolean;
    /** Reject plans whose steps have weak or missing acceptance criteria. */
    requireStrongAcceptance: boolean;
    /** Prepend a written-approach step that every other step depends on. */
    requireApproach: boolean;
    /** Reject a UI-touching step unless it has an artifact acceptance. */
    requireVisualEvidence: boolean;
    /** A step that touches a user surface must leave an exercised-surface record. */
    requireDogfood: boolean;
    /** A step about an unknown fact must save its cited sources as an artifact. */
    requireResearchEvidence: boolean;
    /** Always add the design checklist to verifier children. */
    requireDesignReview: boolean;
    /** Turn new integration tasks into planning requests automatically. */
    autoPlanFromTasks: boolean;
    /** Reopen a blocked step once on a stronger model instead of giving up. */
    escalation: { enabled: boolean; extraAttempts: number; role: "plan" | "execute" | "review" };
    /** Sort healthy execute models cheapest first. Plan and review keep their order. */
    preferCheapExecution: boolean;
    /** Create a worktree per run; a runtime without worktrees is blocked. */
    isolateWorktrees: boolean;
  };
  logging: { level: string; redactPromptBodies: boolean; file?: string; maxBytes: number; keep: number };
  http: { port: number; token?: string };
  daemon: {
    tickMs: number;
    leaseTtlMs: number;
    heartbeatMs: number;
    maxConcurrent: number;
    staleRunMs: number;
    /** A run older than this is interrupted and retried. 0 disables. */
    maxRunMs: number;
    /** A run with no runtime activity for this long is interrupted and retried. 0 disables. */
    stallMs: number;
    /** Dispatch stops below this much free disk space. */
    minFreeBytes: number;
  };
  /** Context pressure forces a plan-document handoff before compaction. */
  continuation: { contextPressureRatio: number };
  /** Agent skills: markdown instructions matched to a step and injected into its prompt. */
  skills: { dir?: string; limit: number; maxTokens: number };
  /** Idle runtime sessions kept warm per role. 0 disables the pool. */
  pool: { maxIdle: number };
  /** Re-authorize with T3 by itself when a credential is rejected. */
  auth: { autoReauth: boolean; reauthTimeoutMs: number; healthIntervalMs: number; maxBackoffMs: number };
  /** Days to keep processed events and audit rows. 0 keeps everything. */
  retention: { eventsDays: number; auditDays: number; outboxDays: number };
  /** FULL fsyncs every commit, surviving power loss; NORMAL survives crashes only. */
  durability: { synchronous: "NORMAL" | "FULL" };
  /** Commit and push gates: what Conductor may publish, and where. */
  git: {
    autoCommit: "off" | "onStep";
    autoPush: "off" | "onStep" | "onPlan";
    branchPrefix: string;
    protectedBranches: string[];
    requireFullSuite: boolean;
    secretScan: boolean;
  };
  /** Context compaction: projection, canary and trigger. */
  compaction: {
    enabled: boolean;
    strategy: "runtime" | "local";
    pressureRatio: number;
    keepRecentItems: number;
    toolResultMaxChars: number;
    proseTokens: number;
    maxSummaryPasses: number;
    canary: boolean;
    maxFacts: number;
    contextReinjectTokens: number;
    checkpointTokens: number;
    minFillRatio: number;
    cooldownMs: number;
    scoreThreshold: number;
    weights: {
      fill: number;
      projected: number;
      latency: number;
      failures: number;
      resets: number;
      repairs: number;
      canary: number;
    };
  };
  /** How much recalled memory may enter one prompt. */
  memory: { maxTokens: number; consolidateDays: number; maxPerWorkspace: number };
  /** Default timeout per acceptance command when the criterion names none. */
  acceptance: { defaultTimeoutMs: number };
  /** Outbox retry policy. Network outages use offlineMs and never dead-letter. */
  retry: { baseMs: number; maxMs: number; maxAttempts: number; offlineMs: number };
  /** Fixed operational numbers that used to be hardcoded. */
  limits: { maxBodyBytes: number; webhookFreshnessSeconds: number; streamReconnectMs: number };
  /** Loop sizes and maintenance cadences. Defaults match historic behavior. */
  tuning: {
    outboxBatch: number;
    verifyBatch: number;
    dispatchBatch: number;
    memoryRecallLimit: number;
    verifyOutputBytes: number;
    pruneIntervalMs: number;
    consolidateIntervalMs: number;
    optimizeIntervalMs: number;
    uncertainReconcileMs: number;
    truthReconcileMs: number;
  };
  /** OTLP/HTTP JSON span export. */
  tracing: { enabled: boolean; endpoint?: string; apiKey?: string; serviceName: string };
}

export const DEFAULT_CONFIG: ConductorConfig = {
  databases: {},
  runtime: { id: "opencode", baseUrl: "http://127.0.0.1:49374" },
  integrations: {
    linear: { enabled: false },
    sentry: { enabled: false },
    slack: { enabled: false },
    notion: { enabled: false },
    github: { enabled: false },
  },
  classifier: { askThreshold: 30, proposeThreshold: 71, version: "rules-1" },
  budgets: {
    workspace: { maxTokens: 4_000_000, maxMinutes: 480, maxAttempts: 500, maxConcurrent: 2 },
    day: { maxTokens: 4_000_000, maxMinutes: 720, maxAttempts: 1000, maxConcurrent: 2 },
  },
  approvals: { channels: ["cli"], planExpiryMinutes: 30, permissionExpiryMinutes: 10, mergeExpiryMinutes: 1440 },
  prompt: { tokenBudget: 12_000, profile: "auto" },
  metrics: { enabled: false, flushMs: 30_000 },
  models: { roles: { plan: [], execute: [], review: [] }, cooldownMs: 300_000, prices: {} },
  notifications: { sound: "none" },
  policy: {
    autoAcceptPlans: false,
    blockPlanOnBlockedStep: true,
    permissionMode: "safe",
    rematerializeSession: false,
    requireStrongAcceptance: false,
    requireApproach: false,
    requireVisualEvidence: true,
    requireDogfood: false,
    requireResearchEvidence: true,
    requireDesignReview: true,
    autoPlanFromTasks: false,
    escalation: { enabled: false, extraAttempts: 1, role: "plan" },
    preferCheapExecution: false,
    isolateWorktrees: false,
  },
  logging: { level: "info", redactPromptBodies: true, maxBytes: 10 * 1024 * 1024, keep: 5 },
  http: { port: 7717 },
  daemon: {
    tickMs: 1000,
    leaseTtlMs: 60_000,
    heartbeatMs: 20_000,
    maxConcurrent: 2,
    staleRunMs: 15 * 60_000,
    maxRunMs: 60 * 60_000,
    stallMs: 45 * 60_000,
    minFreeBytes: 100 * 1024 * 1024,
  },
  continuation: { contextPressureRatio: 0.8 },
  skills: { limit: 3, maxTokens: 800 },
  pool: { maxIdle: 2 },
  auth: { autoReauth: true, reauthTimeoutMs: 600_000, healthIntervalMs: 60_000, maxBackoffMs: 300_000 },
  retention: { eventsDays: 0, auditDays: 0, outboxDays: 0 },
  durability: { synchronous: "NORMAL" },
  git: {
    autoCommit: "onStep",
    autoPush: "off",
    branchPrefix: "conductor/",
    protectedBranches: ["master", "main"],
    requireFullSuite: true,
    secretScan: true,
  },
  compaction: {
    enabled: false,
    strategy: "runtime",
    pressureRatio: 0.8,
    keepRecentItems: 12,
    toolResultMaxChars: 600,
    proseTokens: 400,
    maxSummaryPasses: 2,
    canary: true,
    maxFacts: 100,
    contextReinjectTokens: 300,
    checkpointTokens: 500,
    minFillRatio: 0.5,
    cooldownMs: 30 * 60_000,
    scoreThreshold: 3,
    weights: { fill: 2, projected: 2, latency: 2, failures: 1, resets: 2, repairs: 1, canary: 10 },
  },
  memory: { maxTokens: 300, consolidateDays: 0, maxPerWorkspace: 500 },
  acceptance: { defaultTimeoutMs: 10 * 60_000 },
  retry: { baseMs: 500, maxMs: 60_000, maxAttempts: 10, offlineMs: 5 * 60_000 },
  limits: { maxBodyBytes: 1_048_576, webhookFreshnessSeconds: 300, streamReconnectMs: 1000 },
  tuning: {
    outboxBatch: 100,
    verifyBatch: 10,
    dispatchBatch: 10,
    memoryRecallLimit: 10,
    verifyOutputBytes: 8000,
    pruneIntervalMs: 60 * 60_000,
    consolidateIntervalMs: 86_400_000,
    optimizeIntervalMs: 86_400_000,
    uncertainReconcileMs: 5 * 60_000,
    truthReconcileMs: 10 * 60_000,
  },
  tracing: { enabled: false, serviceName: "conductor" },
};

function merge<T>(conductorConfig: T, override: unknown): T {
  if (override === undefined || override === null) return conductorConfig;
  if (Array.isArray(conductorConfig) || Array.isArray(override)) {
    assertType<T>(override);
    return override;
  }
  if (isRecord(conductorConfig) && isRecord(override)) {
    const out: Record<string, unknown> = { ...conductorConfig };
    for (const [key, entry] of Object.entries(override)) {
      out[key] = key in out ? merge(out[key], entry) : entry;
    }
    assertType<T>(out);
    return out;
  }
  assertType<T>(override);
  return override;
}

export function mergeConfig(conductorConfig: ConductorConfig, override: unknown): ConductorConfig {
  return merge(conductorConfig, override);
}

export function loadConfig(path?: string, env: Record<string, string | undefined> = process.env): ConductorConfig {
  let config = DEFAULT_CONFIG;
  if (path) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      throw new ConductorError("invalid_input", `config file not found: ${path}`);
    }
    config = mergeConfig(config, parseJson(raw, {}));
  }
  const envOverride: Record<string, unknown> = {};
  if (env.CONDUCTOR_RUNTIME) envOverride.runtime = { id: env.CONDUCTOR_RUNTIME };
  if (env.CONDUCTOR_DATABASE) envOverride.databasePath = env.CONDUCTOR_DATABASE;
  if (env.CONDUCTOR_WORKSPACE) envOverride.workspaceRoot = env.CONDUCTOR_WORKSPACE;
  if (env.CONDUCTOR_HTTP_PORT) envOverride.http = { port: Number(env.CONDUCTOR_HTTP_PORT) };
  if (env.CONDUCTOR_HTTP_TOKEN)
    envOverride.http = { ...(isRecord(envOverride.http) ? envOverride.http : {}), token: env.CONDUCTOR_HTTP_TOKEN };
  if (env.CONDUCTOR_LOG_LEVEL) envOverride.logging = { level: env.CONDUCTOR_LOG_LEVEL };
  if (env.CONDUCTOR_ASK_THRESHOLD) envOverride.classifier = { askThreshold: Number(env.CONDUCTOR_ASK_THRESHOLD) };
  if (env.CONDUCTOR_PROPOSE_THRESHOLD)
    envOverride.classifier = { proposeThreshold: Number(env.CONDUCTOR_PROPOSE_THRESHOLD) };
  if (env.CONDUCTOR_PROMPT_BUDGET) envOverride.prompt = { tokenBudget: Number(env.CONDUCTOR_PROMPT_BUDGET) };
  return mergeConfig(config, envOverride);
}

/**
 * Persists a budget change so the next period inherits it. The day row is
 * recreated from config at the start of every period; updating only the row
 * would silently reset tomorrow.
 */
export function persistBudgetLimits(
  path: string,
  scope: "workspace" | "plan" | "day",
  limits: BudgetLimits,
): void {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(parsed)) throw new ConductorError("invalid_input", `${path} is not a JSON object`);
  const budgets = isRecord(parsed.budgets) ? parsed.budgets : {};
  const current = isRecord(budgets[scope]) ? budgets[scope] : {};
  budgets[scope] = { ...current, ...limits };
  parsed.budgets = budgets;
  writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`);
}
