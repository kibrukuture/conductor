export interface BudgetLimits {
  maxTokens?: number | undefined;
  maxMinutes?: number | undefined;
  maxAttempts?: number | undefined;
  maxConcurrent?: number | undefined;
}

/** The recorded transport decision: explicit, else inferred from mcpUrl. */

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
  /** Graph campaign seat quotas: per workspace and per cohort. */
  seats: { maxActiveSeats: number; cohortQuota: number };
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
    seatAllocation: boolean;
    /**
     * Admit from the plan graph. False keeps the serial one-active rule and
     * stops the graph driver from admitting; true uses surface claims.
     */
    graphAdmission: boolean;
    /** The one command every plan must run before it can finish. */
    repoGateCommand: string;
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
  acceptance: { defaultTimeoutMs: number; transientBudgetMs: number };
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
