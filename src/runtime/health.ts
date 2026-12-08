export interface HealthState {
  failures: number;
  nextProbeAt: number;
  unhealthy: boolean;
}

export interface HealthOptions {
  intervalMs: number;
  maxBackoffMs: number;
}

/**
 * Tracks whether a runtime is reachable. It only records; the caller audits
 * transitions and decides what to do, so the policy stays in one place.
 */
export class ConnectionHealth {
  private states = new Map<string, HealthState>();
  private options: HealthOptions;

  constructor(options: HealthOptions) {
    this.options = options;
  }

  state(id: string): HealthState {
    const isExisting = this.states.get(id);
    if (isExisting) return isExisting;
    const healthState: HealthState = { failures: 0, nextProbeAt: 0, unhealthy: false };
    this.states.set(id, healthState);
    return healthState;
  }

  canProbe(id: string, now: number): boolean {
    return now >= this.state(id).nextProbeAt;
  }

  isUnhealthy(id: string): boolean {
    return this.state(id).unhealthy;
  }

  recordSuccess(id: string): { recovered: boolean } {
    const state = this.state(id);
    const recovered = state.unhealthy;
    state.failures = 0;
    state.unhealthy = false;
    state.nextProbeAt = 0;
    return { recovered };
  }

  /** Returns whether this is the first failure of a streak and the next delay. */
  recordFailure(id: string, now: number): { isLost: boolean; failures: number; backoffMs: number } {
    const state = this.state(id);
    state.failures++;
    const isLost = !state.unhealthy;
    state.unhealthy = true;
    const backoffMs = Math.min(this.options.maxBackoffMs, this.options.intervalMs * 2 ** (state.failures - 1));
    state.nextProbeAt = now + backoffMs;
    return { isLost, failures: state.failures, backoffMs };
  }
}
