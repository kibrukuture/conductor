import type { Database } from "bun:sqlite";
import type { SessionRow, StepRow } from "#src/engine/rows.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import { row as rowOf } from "#src/shared/core.ts";

/** The runtime registry the target resolution reads. */
export interface RunTargetHost {
  readonly db: Database;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
}

function liveSeatStatus(db: Database, planId: string): string | null {
  return (
    rowOf<{ status: string }>(
      db
        .query(
          "SELECT status FROM seats WHERE plan_id = ? AND released_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .get(planId),
    )?.status ?? null
  );
}

function activeSeatSession(db: Database, planId: string): SessionRow | null {
  return rowOf<SessionRow>(
    db
      .query(
        `SELECT ss.* FROM seats s JOIN sessions ss ON ss.id = s.session_id
         WHERE s.plan_id = ? AND s.released_at IS NULL AND s.status IN ('active','waiting')
           AND ss.detached_at IS NULL
         ORDER BY s.created_at DESC, s.id DESC LIMIT 1`,
      )
      .get(planId),
  );
}

/**
 * Resolves the runtime and session a step runs in. The plan's active seat
 * session wins, then the plan session. A seat never collapses to another
 * plan's session; the legacy runtime lookup only serves a plan with no seat.
 */
export function resolveTarget(
  host: RunTargetHost,
  step: StepRow,
  session: SessionRow,
): { adapter: RuntimeAdapter; target: SessionRow } | { error: string } {
  const seatSession = activeSeatSession(host.db, step.plan_id);
  const seatStatus = liveSeatStatus(host.db, step.plan_id);
  if (!seatSession && seatStatus !== null) {
    return { error: `plan ${step.plan_id} has a ${seatStatus} seat; refusing the origin session` };
  }
  const base = seatSession ?? session;
  const runtimeName = step.runtime ?? base.runtime;
  const adapter = host.runtimes[runtimeName] ?? (host.runtime.id === runtimeName ? host.runtime : null);
  if (!adapter) return { error: `unknown runtime: ${runtimeName}` };
  if (runtimeName === base.runtime) return { adapter, target: base };
  if (seatSession) {
    return { error: `seat session ${seatSession.id} runs ${base.runtime}; step requires ${runtimeName}` };
  }
  const target = rowOf<SessionRow>(
    host.db
      .query(
        "SELECT * FROM sessions WHERE workspace_id = ? AND runtime = ? AND detached_at IS NULL ORDER BY created_at LIMIT 1",
      )
      .get(session.workspace_id, runtimeName),
  );
  if (!target) return { error: `no session for runtime ${runtimeName} in this workspace` };
  return { adapter, target };
}
