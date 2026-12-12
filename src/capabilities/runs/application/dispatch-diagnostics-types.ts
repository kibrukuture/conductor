import type { Database } from "bun:sqlite";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";

/** Every gate that can stop a dispatch. A refusal names one of these. */
export const DISPATCH_GATE_LIST = [
  "kill_switch",
  "disk",
  "plan_not_active",
  "step_not_ready",
  "session_missing",
  "session_detached",
  "runtime_unknown",
  "thread_busy",
  "runtime_unhealthy",
  "lease_held",
  "budget_exhausted",
  "concurrency_limit",
  "worktree_unsupported",
  "worktree_failed",
  "stale_plan_base",
] as const;
export type DispatchGate = (typeof DISPATCH_GATE_LIST)[number];

export interface DispatchCheck {
  readonly gate: DispatchGate;
  readonly ok: boolean;
  readonly detail: string;
  readonly since?: number;
}

export type DispatchDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly gate: DispatchGate; readonly detail: string; readonly since?: number };

export interface DispatchExplanation {
  readonly decision: DispatchDecision;
  readonly checks: readonly DispatchCheck[];
}

/** The engine facts a dispatch decision reads; all read-only. */
export interface DispatchFacts {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
  readonly workspaceRoot: string;
  readonly health: ConnectionHealth;
  isKilled(): boolean;
}

/** Local facts only, for activation preflight where no runtime call is safe. */
export type PreflightFacts = Pick<DispatchFacts, "db" | "config" | "now" | "runtime"> & {
  readonly runtimes?: Record<string, RuntimeAdapter>;
  readonly ownerId?: string;
  readonly workspaceRoot?: string;
  readonly killed?: boolean;
};

export function failed(gate: DispatchGate, detail: string, since?: number): DispatchCheck {
  return since === undefined ? { gate, ok: false, detail } : { gate, ok: false, detail, since };
}

export function hasPassed(gate: DispatchGate, detail: string): DispatchCheck {
  return { gate, ok: true, detail };
}

export function dayPeriod(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function budgetGate(reason: string): DispatchGate {
  return reason.includes("concurrency") ? "concurrency_limit" : "budget_exhausted";
}

export interface LocalInput {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
  readonly workspaceRoot: string | null;
  readonly killed: boolean;
}
