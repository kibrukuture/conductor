export interface PooledSession {
  /** Conductor session id. */
  id: string;
  role: string;
}

/** Keeps idle sessions per role so a subagent does not start cold. */
export class SessionPool {
  private idle = new Map<string, PooledSession[]>();
  private maxIdle: number;

  constructor(maxIdle = 2) {
    this.maxIdle = Math.max(0, maxIdle);
  }

  acquire(role: string): PooledSession | undefined {
    return this.idle.get(role)?.pop();
  }

  /** Returns false when the pool is full or disabled. */
  release(session: PooledSession): boolean {
    if (this.maxIdle === 0) return false;
    const list = this.idle.get(session.role) ?? [];
    // Compare by id: callers pass fresh objects, and a session must not appear twice.
    if (list.some((idle) => idle.id === session.id) || list.length >= this.maxIdle) return false;
    list.push(session);
    this.idle.set(session.role, list);
    return true;
  }

  size(role?: string): number {
    if (role) return this.idle.get(role)?.length ?? 0;
    let total = 0;
    for (const list of this.idle.values()) total += list.length;
    return total;
  }
}
