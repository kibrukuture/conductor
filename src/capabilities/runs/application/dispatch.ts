import type { Database } from "bun:sqlite";
import { statfsSync } from "node:fs";
import { audit } from "../../../engine/domain";
import type { StepRow } from "../../../engine/rows";
import { getStep } from "../../../engine/store";
import type { ConnectionHealth } from "../../../runtime/health";
import type { SessionPool } from "../../../runtime/pool";
import type { RuntimeAdapter } from "../../../runtime/runtime";
import type { ConductorConfig } from "../../../shared/config";
import { ConductorError } from "../../../shared/core";
import type { Logger } from "../../../shared/logging";
import type { Metrics } from "../../../telemetry/metrics";
import { dispatchStep, type RunStepHost } from "./dispatch-step";
import type { RunPort } from "./port";

/** The run-start surface a dispatcher needs from the engine. */
export interface RunDispatchHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
  readonly now: number;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly pool: SessionPool;
  readonly health: ConnectionHealth;
  readonly workspaceRoot: string;
  readonly runs: RunPort;
  isKilled(): boolean;
}

/**
 * A full disk corrupts SQLite and loses work, so dispatch stops before it
 * happens. The audit entry is throttled to one per minute.
 */
export function diskGuard(host: RunDispatchHost): boolean {
  let free: number;
  try {
    const stats = statfsSync(host.workspaceRoot);
    free = stats.bavail * stats.bsize;
  } catch {
    return true; // cannot measure, do not block
  }
  if (free >= host.config.daemon.minFreeBytes) return true;
  const now = host.now;
  const last = host.db.query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'daemon.disk_low'").get() as {
    at: number | null;
  };
  if (!last.at || now - last.at >= 60_000) {
    audit(host.db, now, "system", "daemon.disk_low", "workspace", host.workspaceRoot, undefined, {
      freeBytes: free,
      minFreeBytes: host.config.daemon.minFreeBytes,
    });
  }
  return false;
}

export async function dispatchReadySteps(
  host: RunDispatchHost & RunStepHost,
  limit = host.config.tuning.dispatchBatch,
): Promise<number> {
  if (host.isKilled()) return 0;
  if (!diskGuard(host)) return 0;
  const candidates = host.db
    .query(
      `SELECT s.* FROM steps s JOIN plans p ON p.id = s.plan_id
       WHERE p.status = 'active' AND s.status IN ('ready','repairing')
       ORDER BY s.priority DESC, s.created_at LIMIT ?`,
    )
    .all(limit) as StepRow[];
  let dispatched = 0;
  for (const step of candidates) {
    if (await dispatchStep(host, step)) dispatched++;
  }
  return dispatched;
}

export async function startStep(host: RunDispatchHost & RunStepHost, stepId: string): Promise<boolean> {
  const step = getStep(host.db, stepId);
  if (!step) throw new ConductorError("not_found", `step ${stepId}`);
  if (step.status !== "ready" && step.status !== "repairing") {
    throw new ConductorError("conflict", `step is ${step.status}`);
  }
  return dispatchStep(host, step);
}
