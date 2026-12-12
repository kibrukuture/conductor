import { z } from "zod";
import { jsonShape } from "#src/shared/schema.ts";

export const budgetLimitsSchema = z.object({
  maxTokens: z.number().optional(),
  maxMinutes: z.number().optional(),
  maxAttempts: z.number().optional(),
  maxConcurrent: z.number().optional(),
});

export type BudgetLimits = z.infer<typeof budgetLimitsSchema>;

export const openCodeSettingsSchema = z
  .object({
    /** The OpenCode program: a name on the PATH or a full path. */
    bin: z.string(),
    /** `provider/model`, for example `subq/subq-savant-1.4`. */
    model: z.string(),
    /** The one model service the agent may use. A key never goes through here: a local proxy holds it. */
    provider: z.object({
      id: z.string(),
      package: z.string().exactOptional(),
      baseUrl: z.url(),
      contextLimit: z.number(),
      outputLimit: z.number(),
    }),
  })
  .refine(({ model, provider }) => model.startsWith(`${provider.id}/`), "the model must belong to the provider");

export type OpenCodeSettings = z.infer<typeof openCodeSettingsSchema>;

export const conductorConfigSchema = z.object({
  workspaceRoot: z.string().exactOptional(),
  databasePath: z.string().exactOptional(),
  /** Named databases served by one process: name to SQLite path. */
  databases: z.record(z.string(), z.string()),
  runtime: z.object({
    id: z.enum(["opencode", "t3code", "generic-http"]),
    baseUrl: z.string().exactOptional(),
    token: z.string().exactOptional(),
    /** Conductor starts OpenCode itself, in a sandbox. Without it, `opencode` is a server at `baseUrl`. */
    opencode: openCodeSettingsSchema.exactOptional(),
    t3code: z
      .object({
        enabled: z.boolean(),
        /** How Conductor reaches T3: the CLI (chosen default) or MCP over HTTP. */
        transport: z.enum(["cli", "mcp"]).exactOptional(),
        mcpUrl: z.string().exactOptional(),
        projectId: z.string().exactOptional(),
        projectPath: z.string().exactOptional(),
        bin: z.string().exactOptional(),
        baseDir: z.string().exactOptional(),
        provider: z.string().exactOptional(),
        model: z.string().exactOptional(),
        runtimeMode: z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]).exactOptional(),
      })
      .exactOptional(),
  }),
  integrations: z.record(
    z.string(),
    z.object({
      enabled: z.boolean(),
      options: z.record(z.string(), jsonShape).exactOptional(),
      writeBack: z.boolean().exactOptional(),
    }),
  ),
  classifier: z.object({
    askThreshold: z.number(),
    proposeThreshold: z.number(),
    version: z.string().exactOptional(),
  }),
  budgets: z.object({
    workspace: budgetLimitsSchema.exactOptional(),
    plan: budgetLimitsSchema.exactOptional(),
    day: budgetLimitsSchema.exactOptional(),
  }),
  approvals: z.object({
    channels: z.array(z.string()),
    planExpiryMinutes: z.number(),
    permissionExpiryMinutes: z.number(),
    mergeExpiryMinutes: z.number(),
    /** HTTP channel target (a Slack workflow, a relay, any JSON endpoint). */
    httpUrl: z.string().exactOptional(),
    httpToken: z.string().exactOptional(),
    /** T3 thread that receives approval messages for the t3 channel. */
    t3ThreadId: z.string().exactOptional(),
    /** Accept signed Slack interactive callbacks at /webhooks/slack/interactive. */
    slackInteractive: z.boolean().exactOptional(),
    slackToken: z.string().exactOptional(),
    slackChannel: z.string().exactOptional(),
  }),
  /**
   * `deliberate` asks the agent to plan before editing and review after.
   * `auto` picks deliberate for code-changing plans and concise otherwise.
   */
  prompt: z.object({
    tokenBudget: z.number(),
    profile: z.enum(["concise", "deliberate", "auto"]),
  }),
  metrics: z.object({
    enabled: z.boolean(),
    endpoint: z.string().exactOptional(),
    apiKey: z.string().exactOptional(),
    flushMs: z.number(),
  }),
  /**
   * Role catalog for model routing. Each role is an ordered list of model ids;
   * a model that fails is cooled down and the next candidate is used.
   */
  models: z.object({
    roles: z.object({
      plan: z.array(
        z.union([
          z.string(),
          z.object({
            model: z.string(),
            provider: z.string().exactOptional(),
            instanceId: z.string().exactOptional(),
            variant: z.string().exactOptional(),
          }),
        ]),
      ),
      execute: z.array(
        z.union([
          z.string(),
          z.object({
            model: z.string(),
            provider: z.string().exactOptional(),
            instanceId: z.string().exactOptional(),
            variant: z.string().exactOptional(),
          }),
        ]),
      ),
      review: z.array(
        z.union([
          z.string(),
          z.object({
            model: z.string(),
            provider: z.string().exactOptional(),
            instanceId: z.string().exactOptional(),
            variant: z.string().exactOptional(),
          }),
        ]),
      ),
    }),
    cooldownMs: z.number(),
    /** Dollars per million tokens, per model id. */
    prices: z.record(
      z.string(),
      z.object({
        inputPerMTok: z.number(),
        outputPerMTok: z.number(),
      }),
    ),
  }),
  /** `plan` sounds when a plan finishes, `turn` sounds on every run too. */
  notifications: z.object({
    sound: z.enum(["none", "turn", "plan"]),
  }),
  policy: z.object({
    blockPlanOnBlockedStep: z.boolean(),
    /** ask: surface every permission. safe: auto-approve low-risk, ask for the rest. all: approve everything not hard-blocked. */
    permissionMode: z.enum(["ask", "safe", "all"]),
    /** Reject plans whose steps have weak or missing acceptance criteria. */
    requireStrongAcceptance: z.boolean(),
    /** Prepend a written-approach step that every other step depends on. */
    requireApproach: z.boolean(),
    /** Reject a UI-touching step unless it has an artifact acceptance. */
    requireVisualEvidence: z.boolean(),
    /** A step that touches a user surface must leave an exercised-surface record. */
    requireDogfood: z.boolean(),
    /** A step about an unknown fact must save its cited sources as an artifact. */
    requireResearchEvidence: z.boolean(),
    /** Always add the design checklist to verifier children. */
    requireDesignReview: z.boolean(),
    /** Turn new integration tasks into planning requests automatically. */
    autoPlanFromTasks: z.boolean(),
    /** Reopen a blocked step once on a stronger model instead of giving up. */
    escalation: z.object({
      enabled: z.boolean(),
      extraAttempts: z.number(),
      role: z.enum(["plan", "execute", "review"]),
    }),
    /** Sort healthy execute models cheapest first. Plan and review keep their order. */
    preferCheapExecution: z.boolean(),
    /** Create a worktree per run; a runtime without worktrees is blocked. */
    isolateWorktrees: z.boolean(),
  }),
  logging: z.object({
    level: z.string(),
    redactPromptBodies: z.boolean(),
    file: z.string().exactOptional(),
    maxBytes: z.number(),
    keep: z.number(),
  }),
  http: z.object({
    port: z.number(),
    token: z.string().exactOptional(),
  }),
  daemon: z.object({
    tickMs: z.number(),
    leaseTtlMs: z.number(),
    heartbeatMs: z.number(),
    maxConcurrent: z.number(),
    staleRunMs: z.number(),
    /** A run older than this is interrupted and retried. 0 disables. */
    maxRunMs: z.number(),
    /** A run with no runtime activity for this long is interrupted and retried. 0 disables. */
    stallMs: z.number(),
    /** Dispatch stops below this much free disk space. */
    minFreeBytes: z.number(),
  }),
  /** Context pressure forces a plan-document handoff before compaction. */
  continuation: z.object({
    contextPressureRatio: z.number(),
  }),
  /** Conductor's own rule notes (its skills folder) matched to a step and put in its prompt. */
  skills: z.object({
    limit: z.number(),
    maxTokens: z.number(),
  }),
  /** Re-authorize with T3 by itself when a credential is rejected. */
  auth: z.object({
    autoReauth: z.boolean(),
    reauthTimeoutMs: z.number(),
    healthIntervalMs: z.number(),
    maxBackoffMs: z.number(),
  }),
  /** Days to keep processed events and audit rows. 0 keeps everything. */
  retention: z.object({
    eventsDays: z.number(),
    auditDays: z.number(),
    outboxDays: z.number(),
  }),
  /** FULL fsyncs every commit, surviving power loss; NORMAL survives crashes only. */
  durability: z.object({
    synchronous: z.enum(["NORMAL", "FULL"]),
  }),
  /** Commit and push gates: what Conductor may publish, and where. */
  git: z.object({
    autoCommit: z.enum(["off", "onStep"]),
    autoPush: z.enum(["off", "onStep", "onPlan"]),
    branchPrefix: z.string(),
    protectedBranches: z.array(z.string()),
    requireFullSuite: z.boolean(),
    secretScan: z.boolean(),
  }),
  /** Context compaction: projection, canary and trigger. */
  compaction: z.object({
    enabled: z.boolean(),
    strategy: z.enum(["runtime", "local"]),
    pressureRatio: z.number(),
    keepRecentItems: z.number(),
    toolResultMaxChars: z.number(),
    proseTokens: z.number(),
    maxSummaryPasses: z.number(),
    canary: z.boolean(),
    maxFacts: z.number(),
    checkpointTokens: z.number(),
    minFillRatio: z.number(),
    cooldownMs: z.number(),
    scoreThreshold: z.number(),
    weights: z.object({
      fill: z.number(),
      projected: z.number(),
      latency: z.number(),
      failures: z.number(),
      resets: z.number(),
      repairs: z.number(),
      canary: z.number(),
    }),
  }),
  /** How much recalled memory may enter one prompt. */
  memory: z.object({
    maxTokens: z.number(),
    consolidateDays: z.number(),
    maxPerWorkspace: z.number(),
  }),
  /** Default timeout per acceptance command when the criterion names none. */
  acceptance: z.object({
    defaultTimeoutMs: z.number(),
    transientBudgetMs: z.number(),
  }),
  /** Outbox retry policy. Network outages use offlineMs and never dead-letter. */
  retry: z.object({
    baseMs: z.number(),
    maxMs: z.number(),
    maxAttempts: z.number(),
    offlineMs: z.number(),
  }),
  /** Fixed operational numbers that used to be hardcoded. */
  limits: z.object({
    maxBodyBytes: z.number(),
    webhookFreshnessSeconds: z.number(),
    streamReconnectMs: z.number(),
  }),
  /** Loop sizes and maintenance cadences. Defaults match historic behavior. */
  tuning: z.object({
    outboxBatch: z.number(),
    verifyBatch: z.number(),
    dispatchBatch: z.number(),
    memoryRecallLimit: z.number(),
    verifyOutputBytes: z.number(),
    pruneIntervalMs: z.number(),
    consolidateIntervalMs: z.number(),
    optimizeIntervalMs: z.number(),
    uncertainReconcileMs: z.number(),
    truthReconcileMs: z.number(),
  }),
  /** OTLP/HTTP JSON span export. */
  tracing: z.object({
    enabled: z.boolean(),
    endpoint: z.string().exactOptional(),
    apiKey: z.string().exactOptional(),
    serviceName: z.string(),
  }),
});

export type ConductorConfig = z.infer<typeof conductorConfigSchema>;
