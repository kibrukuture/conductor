export interface HealthState {
  failures: number;
  nextProbeAt: number;
  unhealthy: boolean;
  /** When the current streak of failures began, or null when healthy. */
  unhealthySince: number | null;
  /** The latest failure, so whatever waits can say what it waits for. */
  reason: string | null;
}

export interface HealthOptions {
  intervalMs: number;
  maxBackoffMs: number;
}

/**
 * The first wait after a failure. Most failures are a hiccup that is over in a
 * second, so the first look is quick and only a failure that lasts waits long.
 */
export const FIRST_RETRY_MS = 2000;

/** The health entry of one conversation, kept apart from its runtime's. */
export function threadHealthId(sessionId: string): string {
  return `thread:${sessionId}`;
}

/**
 * Tracks whether a runtime, or one conversation on it, is usable. It only
 * records; the caller audits transitions and decides what to do, so the policy
 * stays in one place.
 */
export class ConnectionHealth {
  private states = new Map<string, HealthState>();
  private options: HealthOptions;
  private hasLostThread = false;

  constructor(options: HealthOptions) {
    this.options = options;
  }

  state(id: string): HealthState {
    const isExisting = this.states.get(id);
    if (isExisting) return isExisting;
    const healthState: HealthState = {
      failures: 0,
      nextProbeAt: 0,
      unhealthy: false,
      unhealthySince: null,
      reason: null,
    };
    this.states.set(id, healthState);
    return healthState;
  }

  canProbe(id: string, now: number): boolean {
    return now >= this.state(id).nextProbeAt;
  }

  isUnhealthy(id: string): boolean {
    return this.state(id).unhealthy;
  }

  /** Any proof that it works: a probe, an accepted prompt, an event it sent. */
  recordSuccess(id: string, now: number): { recovered: boolean } {
    const state = this.state(id);
    const recovered = state.unhealthy;
    state.failures = 0;
    state.unhealthy = false;
    state.unhealthySince = null;
    state.reason = null;
    state.nextProbeAt = now + this.options.intervalMs;
    return { recovered };
  }

  /** Returns whether this is the first failure of a streak and the next delay. */
  recordFailure(
    id: string,
    now: number,
    reason: string | null = null,
  ): { isLost: boolean; failures: number; backoffMs: number } {
    const state = this.state(id);
    state.failures++;
    const isLost = !state.unhealthy;
    state.unhealthy = true;
    state.unhealthySince ??= now;
    state.reason = reason;
    const firstMs = Math.min(this.options.intervalMs, FIRST_RETRY_MS);
    const backoffMs = Math.min(this.options.maxBackoffMs, firstMs * 2 ** (state.failures - 1));
    state.nextProbeAt = now + backoffMs;
    return { isLost, failures: state.failures, backoffMs };
  }

  /** A conversation is gone: it should be replaced on the next tick, not on the next routine look. */
  reportLostThread(): void {
    this.hasLostThread = true;
  }

  /** True once after a conversation was reported lost. */
  takeLostThread(): boolean {
    const isLost = this.hasLostThread;
    this.hasLostThread = false;
    return isLost;
  }
}
