import type { Database } from "bun:sqlite";
import { z } from "zod";

/** The long effects the engine runs once per entity. */
const EFFECT_KIND_LIST = ["final-gate", "finish", "launch", "admission", "outbox", "merge-review"] as const;
export type EffectKind = (typeof EFFECT_KIND_LIST)[number];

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

export const effectLeaseRowSchema = z.object({
  id: z.string(),
  kind: z.enum(EFFECT_KIND_LIST),
  entity_id: z.string(),
  owner: z.string(),
  token: z.number(),
  acquired_at: z.number(),
  heartbeat_at: z.number(),
  expires_at: z.number(),
  released_at: z.number().nullable(),
  status: z.enum(["active", "done", "failed", "cancelled"]),
  idempotency_key: z.string().nullable(),
  outcome_json: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type EffectLeaseRow = z.infer<typeof effectLeaseRowSchema>;
