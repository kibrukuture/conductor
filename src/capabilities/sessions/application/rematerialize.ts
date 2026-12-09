import type { Database } from "bun:sqlite";
import { acquireLease, getActiveLease, releaseLease } from "#src/capabilities/leases/index.ts";
import { allocateSeat, getSeat, releaseSeat, type SeatHost } from "#src/capabilities/sessions/application/seat.ts";
import type { Seat } from "#src/capabilities/sessions/domain/seat.ts";
import { audit, blockStep, getWorkspace, pausePlan, transition } from "#src/engine/domain.ts";
import { getSession, listPlans, markSessionAttached, markSessionDetached } from "#src/engine/store.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, mustExist, row as rowOf, rows as rowsOf } from "#src/shared/core.ts";

/** The state a lost-session repair reads. */
export interface RematerializeHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly runtimes: Record<string, RuntimeAdapter>;
  readonly ownerId: string;
}

export async function rematerializeLostSessions(
  host: RematerializeHost,
): Promise<{ replaced: number; paused: number }> {
  const now = host.now;
  let replaced = 0;
  let paused = 0;
  for (const plan of listPlans(host.db, "active")) {
    const session = getSession(host.db, plan.session_id);
    if (!session?.attached_at || session.detached_at) continue;
    const adapter = host.runtimes[session.runtime] ?? host.runtime;
    try {
      await adapter.getSession(session.runtime_session_id);
      continue; // live, never replace
    } catch (error) {
      if (!(error instanceof ConductorError) || error.code !== "not_found") continue;
    }
    if (!host.config.policy.rematerializeSession || !adapter.createSession) {
      pausePlan(host.db, plan.id, now, "runtime session lost");
      paused++;
      continue;
    }
    const workspace = getWorkspace(host.db, session.workspace_id);
    if (!workspace) continue;
    const replacement = await adapter.createSession(
      { id: workspace.id, rootPath: workspace.root_path },
      {
        title: `Conductor reattach: ${plan.title}`,
        message: `Read .conductor/plans/${plan.id}.md and reply with exactly: ready`,
      },
    );
    host.db
      .query("UPDATE sessions SET runtime_session_id = ?, updated_at = ? WHERE id = ?")
      .run(replacement.id, now, session.id);
    const lease = getActiveLease(host.db, session.id);
    if (lease) {
      host.db.query("UPDATE leases SET released_at = ?, updated_at = ? WHERE id = ?").run(now, now, lease.id);
    }
    acquireLease(host.db, {
      sessionId: session.id,
      ownerId: host.ownerId,
      ttlMs: host.config.daemon.leaseTtlMs,
      now,
    });
    audit(
      host.db,
      now,
      "system",
      "session.rematerialized",
      "session",
      session.id,
      {
        runtimeSessionId: session.runtime_session_id,
      },
      { runtimeSessionId: replacement.id, planId: plan.id },
    );
    replaced++;
  }
  return { replaced, paused };
}

export const SEAT_RESTART_LIMIT = 3;
export const SEAT_RESTART_WINDOW_MS = 10 * 60_000;

export interface SeatRecoveryHost extends SeatHost {
  readonly runtimes?: Record<string, RuntimeAdapter>;
}

export interface SeatRecoveryResult {
  readonly seat: Seat;
  readonly action: "reattached" | "reallocated" | "quarantined";
}

function recentRestarts(db: Database, planId: string, now: number): number {
  return (
    rowOf<{ n: number }>(
      db
        .query(
          `SELECT COUNT(*) AS n FROM audit_log
           WHERE action = 'seat.reallocated'
             AND json_extract(after_json, '$.planId') = ?
             AND at >= ?`,
        )
        .get(planId, now - SEAT_RESTART_WINDOW_MS),
    )?.n ?? 0
  );
}

/**
 * Recovers one seat. A live thread is reattached in place. A dead thread is
 * replaced with a new seat and a new thread that keeps the old branch worktree;
 * the plan's origin session is never used.
 */
export async function recoverSeat(host: SeatRecoveryHost, seatId: string): Promise<SeatRecoveryResult | null> {
  const seat = getSeat(host.db, seatId);
  if (!seat || seat.releasedAt !== null) return null;
  if (seat.status === "quarantined") return { seat, action: "quarantined" };
  const session = getSession(host.db, seat.sessionId);
  if (!session) return null;
  const adapter = host.runtimes?.[seat.runtime] ?? host.runtime;
  try {
    await adapter.getSession(seat.runtimeSessionId);
    markSessionAttached(host.db, seat.sessionId, host.now);
    return { seat, action: "reattached" };
  } catch (error) {
    if (!(error instanceof ConductorError) || error.code !== "not_found") throw error;
  }

  const restartCount = recentRestarts(host.db, seat.planId, host.now);
  if (restartCount >= SEAT_RESTART_LIMIT) {
    host.db
      .query("UPDATE seats SET status = 'quarantined', updated_at = ? WHERE id = ? AND released_at IS NULL")
      .run(host.now, seat.id);
    const unfinishedSteps = rowsOf<{ id: string }>(
      host.db
        .query(
          `SELECT id FROM steps WHERE plan_id = ?
           AND status IN ('pending','ready','running','verifying','repairing') ORDER BY created_at`,
        )
        .all(seat.planId),
    );
    for (const step of unfinishedSteps) {
      blockStep(host.db, step.id, host.now, "seat quarantined after restart intensity");
    }
    transition(host.db, "plans", seat.planId, ["active", "paused"], "blocked", {}, host.now);
    audit(host.db, host.now, "system", "seat.quarantined", "seat", seat.id, undefined, {
      planId: seat.planId,
      restarts: restartCount,
      windowMs: SEAT_RESTART_WINDOW_MS,
      blockedSteps: unfinishedSteps.map((step) => step.id),
    });
    return { seat: mustExist(getSeat(host.db, seat.id), "seat"), action: "quarantined" };
  }

  releaseSeat(host.db, seat.id, host.now);
  if (seat.leaseId) releaseLease(host.db, seat.leaseId, host.now);
  markSessionDetached(host.db, seat.sessionId, host.now);
  const replacement = await allocateSeat(host, seat.planId, { worktreePath: seat.worktreePath });
  audit(
    host.db,
    host.now,
    "system",
    "seat.reallocated",
    "seat",
    replacement.id,
    { seatId: seat.id, runtimeSessionId: seat.runtimeSessionId },
    { seatId: replacement.id, runtimeSessionId: replacement.runtimeSessionId, planId: seat.planId },
  );
  return { seat: replacement, action: "reallocated" };
}
