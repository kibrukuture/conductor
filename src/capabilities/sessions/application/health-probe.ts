import type { Database } from "bun:sqlite";
import { audit } from "#src/engine/domain.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { row as rowOf } from "#src/shared/core.ts";

/** The runtime registry a health probe walks. */
export interface HealthProbeHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly health: ConnectionHealth;
  readonly workspaceRoot: string;
  autoReauthorize(sessionId: string): Promise<boolean>;
}

/**
 * Probes each runtime at most every healthIntervalMs. Audits only the
 * transitions (lost, reconnected), backs off exponentially, and hands a
 * persistently failing runtime to the reauth worker.
 */
export async function probeRuntimeHealth(host: HealthProbeHost, now = host.now): Promise<number> {
  let probed = 0;
  for (const [name, adapter] of Object.entries(host.runtimes)) {
    if (!host.health.canProbe(name, now)) continue;
    probed++;
    try {
      await adapter.listSessions({ id: "health", rootPath: host.workspaceRoot });
      const { recovered } = host.health.recordSuccess(name);
      if (recovered) audit(host.db, now, "system", "session.reconnected", "runtime", name);
    } catch (error) {
      const { isLost, failures, backoffMs } = host.health.recordFailure(name, now);
      if (isLost) {
        audit(host.db, now, "system", "session.connection_lost", "runtime", name, undefined, {
          error: String(error).slice(0, 200),
          backoffMs,
        });
      }
      if (failures >= 3) {
        const session = rowOf<{ id: string }>(
          host.db
            .query(
              "SELECT id FROM sessions WHERE attached_at IS NOT NULL AND detached_at IS NULL AND runtime = ? LIMIT 1",
            )
            .get(name),
        );
        if (session) void host.autoReauthorize(session.id);
      }
    }
  }
  return probed;
}
