import type { Database } from "bun:sqlite";
import { statfsSync } from "node:fs";
import { z } from "zod";
import { stepRowSchema } from "#src/capabilities/plans/domain/plan.ts";
import { dispatchStep, type RunStepHost } from "#src/capabilities/runs/application/dispatch-step.ts";
import type { RunPort } from "#src/capabilities/runs/application/port.ts";
import { advancePlanReadiness, audit } from "#src/engine/domain.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { getStep } from "#src/engine/store.ts";
import type { ConnectionHealth } from "#src/runtime/health.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, mustExist, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
import type { Logger } from "#src/shared/logging.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";

const diskGuardRowSchema = z.object({ at: z.number().nullable() });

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
  const last = mustExist(
    checkedRow(
      diskGuardRowSchema,
      host.db.query("SELECT MAX(at) AS at FROM audit_log WHERE action = 'daemon.disk_low'").get(),
    ),
    "row",
  );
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
  if (!diskGuard(host)) return 0;
  // Readiness follows state, not the event that changed it. Deriving it before
  // selection means no completion path can leave a runnable step parked.
  for (const plan of checkedRows(idRowSchema, host.db.query("SELECT id FROM plans WHERE status = 'active'").all())) {
    advancePlanReadiness(host.db, plan.id, host.now);
  }
  const candidates = checkedRows(
    stepRowSchema,
    host.db
      .query(
        `SELECT s.* FROM steps s JOIN plans p ON p.id = s.plan_id
       WHERE p.status = 'active' AND s.plan_version = p.version AND s.status IN ('ready','repairing')
       ORDER BY s.priority DESC, s.created_at LIMIT ?`,
      )
      .all(limit),
  );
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
