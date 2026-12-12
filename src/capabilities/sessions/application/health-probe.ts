import type { Database } from "bun:sqlite";
import { audit } from "#src/engine/domain.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import { runtimeFailureKindOf } from "#src/runtime/runtime-failure.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";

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
 * The runtime just did something for Conductor, which proves more than a probe:
 * whatever waited for it goes on now, not at the next probe.
 */
export function noteRuntimeWorks(
  host: Pick<HealthProbeHost, "db" | "health">,
  name: string,
  now: number,
  evidence: string,
): void {
  const { recovered } = host.health.recordSuccess(name, now);
  if (recovered) audit(host.db, now, "system", "session.reconnected", "runtime", name, undefined, { evidence });
}

/**
 * Probes a healthy runtime every healthIntervalMs and a failing one with a
 * growing backoff that starts at seconds. Audits only the transitions (lost,
 * reconnected). An expired login goes to the reauth worker; no other failure
 * does, because logging in again cannot fix it.
 */
export async function probeRuntimeHealth(host: HealthProbeHost, now = host.now): Promise<number> {
  let probed = 0;
  for (const [name, adapter] of Object.entries(host.runtimes)) {
    if (!host.health.canProbe(name, now)) continue;
    probed++;
    try {
      await adapter.listSessions({ id: "health", rootPath: host.workspaceRoot });
      noteRuntimeWorks(host, name, now, "probe");
    } catch (error) {
      const reason = String(error).slice(0, 200);
      const { isLost, backoffMs } = host.health.recordFailure(name, now, reason);
      if (isLost) {
        audit(host.db, now, "system", "session.connection_lost", "runtime", name, undefined, {
          error: reason,
          backoffMs,
        });
      }
      if (host.config.auth.autoReauth && runtimeFailureKindOf(error) === "login_expired") {
        const session = checkedRow(
          idRowSchema,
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
