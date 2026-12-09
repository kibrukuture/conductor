import type { Database } from "bun:sqlite";

/** The long effects the engine runs once per entity. */
export type EffectKind = "final-gate" | "finish" | "launch" | "admission" | "outbox" | "merge-review";

/** How a failure is treated. A retry of a deterministic failure is a loop. */
export type EffectClass = "transient" | "deterministic" | "policy";

export interface EffectHost {
  readonly db: Database;
  readonly owner: string;
  readonly now: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface EffectOptions {
  readonly kind: EffectKind;
  readonly entityId: string;
  readonly idempotencyKey: string;
  readonly ttlMs: number;
  readonly heartbeatMs: number;
  readonly maxAttempts: number;
  readonly classify: (error: unknown) => EffectClass;
}

export interface EffectContext {
  readonly token: number;
  readonly attempt: number;
  /** False once another owner took the lease or the effect was cancelled. */
  readonly isCurrent: () => boolean;
}

export type EffectResult<T> =
  | { readonly status: "done"; readonly outcome: T | null; readonly attempt: number; readonly replayed: boolean }
  | { readonly status: "busy" }
  | { readonly status: "failed"; readonly reason: string; readonly attempt: number }
  | { readonly status: "policy"; readonly reason: string }
  | { readonly status: "cancelled" };

export interface EffectLeaseRow {
  readonly id: string;
  readonly kind: EffectKind;
  readonly entity_id: string;
  readonly owner: string;
  readonly token: number;
  readonly acquired_at: number;
  readonly heartbeat_at: number;
  readonly expires_at: number;
  readonly released_at: number | null;
  readonly status: "active" | "done" | "failed" | "cancelled";
  readonly idempotency_key: string | null;
  readonly outcome_json: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}
