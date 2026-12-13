const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

export interface FixedBehaviour {
  readonly classifier: { readonly askThreshold: number; readonly proposeThreshold: number };
  readonly approvals: {
    readonly planExpiryMinutes: number;
    readonly permissionExpiryMinutes: number;
    readonly mergeExpiryMinutes: number;
  };
  readonly prompt: { readonly tokenBudget: number; readonly checkpointTokens: number; readonly memoryTokens: number };
  readonly modelRestMs: number;
  readonly logFile: { readonly maxBytes: number; readonly keep: number };
  readonly metricsFlushMs: number;
  readonly daemon: {
    readonly tickMs: number;
    readonly leaseTtlMs: number;
    readonly staleRunMs: number;
    readonly maxRunMs: number;
    readonly stallMs: number;
    readonly minFreeBytes: number;
  };
  readonly contextPressureRatio: number;
  readonly runtimeHealth: { readonly intervalMs: number; readonly maxBackoffMs: number };
  readonly maxMemories: number;
  readonly acceptance: { readonly defaultTimeoutMs: number; readonly transientBudgetMs: number };
  readonly retry: {
    readonly baseMs: number;
    readonly maxMs: number;
    readonly maxAttempts: number;
    readonly offlineMs: number;
  };
  readonly limits: {
    readonly maxBodyBytes: number;
    readonly webhookFreshnessSeconds: number;
    readonly streamReconnectMs: number;
  };
  readonly tuning: {
    readonly outboxBatch: number;
    readonly verifyBatch: number;
    readonly dispatchBatch: number;
    readonly verifyOutputBytes: number;
    readonly consolidateIntervalMs: number;
    readonly optimizeIntervalMs: number;
    readonly uncertainReconcileMs: number;
    readonly truthReconcileMs: number;
  };
}

/**
 * How Conductor works, the same for every project and every owner. None of it
 * can be set from a file; a test hands in its own timings as code.
 */
export const FIXED_BEHAVIOUR: FixedBehaviour = {
  /** Below 30 a chat is left alone; from 71 a plan is proposed without asking. */
  classifier: { askThreshold: 30, proposeThreshold: 71 },
  /** A question nobody answers ends by itself, so it can never hold up a plan. A merge may wait a night. */
  approvals: { planExpiryMinutes: 30, permissionExpiryMinutes: 10, mergeExpiryMinutes: 24 * 60 },
  /** Small enough for every model in use, large enough for a step with its last failure. */
  prompt: { tokenBudget: 12_000, checkpointTokens: 500, memoryTokens: 300 },
  /** A model that failed rests this long; most outages of a model service are shorter. */
  modelRestMs: 5 * MINUTE_MS,
  logFile: { maxBytes: 10 * 1024 * 1024, keep: 5 },
  metricsFlushMs: 30 * SECOND_MS,
  daemon: {
    tickMs: SECOND_MS,
    /** Sixty missed ticks: only a process that is really gone loses its lease. */
    leaseTtlMs: MINUTE_MS,
    staleRunMs: 15 * MINUTE_MS,
    /** A step is small by design; an hour means it is going nowhere. */
    maxRunMs: HOUR_MS,
    stallMs: 45 * MINUTE_MS,
    /** Below this git and SQLite start to fail halfway through a write. */
    minFreeBytes: 100 * 1024 * 1024,
  },
  /** Above this the agent program may shorten its memory any moment, so the next prompt carries a checkpoint. */
  contextPressureRatio: 0.8,
  runtimeHealth: { intervalMs: MINUTE_MS, maxBackoffMs: 5 * MINUTE_MS },
  maxMemories: 500,
  /** A full test run of a large project fits in ten minutes; a service that is down gets half an hour to return. */
  acceptance: { defaultTimeoutMs: 10 * MINUTE_MS, transientBudgetMs: 30 * MINUTE_MS },
  /** Without a network nothing is given up: it is tried again every `offlineMs`. */
  retry: { baseMs: 500, maxMs: MINUTE_MS, maxAttempts: 10, offlineMs: 5 * MINUTE_MS },
  /** An hour-old or oversized web message is more likely an attack than news. */
  limits: { maxBodyBytes: 1024 * 1024, webhookFreshnessSeconds: 300, streamReconnectMs: SECOND_MS },
  tuning: {
    outboxBatch: 100,
    verifyBatch: 10,
    dispatchBatch: 10,
    /** Enough of a failure to repair it without drowning the rest of the prompt. */
    verifyOutputBytes: 8000,
    consolidateIntervalMs: 24 * HOUR_MS,
    optimizeIntervalMs: 24 * HOUR_MS,
    uncertainReconcileMs: 5 * MINUTE_MS,
    truthReconcileMs: 10 * MINUTE_MS,
  },
};
