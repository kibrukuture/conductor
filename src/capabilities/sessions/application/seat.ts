import type { Database } from "bun:sqlite";
import { existsSync, rmdirSync, rmSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { acquireLease, releaseLease } from "#src/capabilities/leases/index.ts";
import { createSeatWorktree } from "#src/capabilities/sessions/application/seat-worktree.ts";
import type { Seat, SeatStatus } from "#src/capabilities/sessions/domain/seat.ts";

import { getPlan, getSession, markSessionAttached, upsertSession } from "#src/engine/store.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export interface SeatHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly ownerId?: string;
  /** The engine renders the first message for a new seat. */
  renderSeatSeed?(planId: string): { title: string; message: string } | null;
}

export interface CreateSeatInput {
  readonly planId: string;
  readonly sessionId: string;
  readonly cohort: string;
  readonly runtime: string;
  readonly runtimeSessionId: string;
  readonly branch?: string | null;
  readonly baseCommit?: string | null;
  readonly worktreePath?: string | null;
  readonly leaseId?: string | null;
  readonly status?: SeatStatus;
  readonly now: number;
}

export type BindSeatToPlanInput = CreateSeatInput;

export interface SeatAllocationOptions {
  /** Reuse the worktree of a seat being replaced instead of creating another. */
  readonly worktreePath?: string | null;
}

interface SeatRow {
  readonly id: string;
  readonly plan_id: string;
  readonly session_id: string;
  readonly cohort: string;
  readonly status: string;
  readonly branch: string | null;
  readonly base_commit: string | null;
  readonly worktree_path: string | null;
  readonly lease_id: string | null;
  readonly runtime: string;
  readonly runtime_session_id: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly released_at: number | null;
}

const SEAT_STATUS_SET: ReadonlySet<string> = new Set([
  "reserved",
  "launching",
  "active",
  "waiting",
  "released",
  "quarantined",
]);

function isSeatStatus(status: string): status is SeatStatus {
  return SEAT_STATUS_SET.has(status);
}

function toSeat(seatRow: SeatRow): Seat {
  if (!isSeatStatus(seatRow.status)) {
    throw new ConductorError("internal", `unknown seat status ${seatRow.status}`);
  }
  return {
    id: seatRow.id,
    planId: seatRow.plan_id,
    sessionId: seatRow.session_id,
    cohort: seatRow.cohort,
    status: seatRow.status,
    branch: seatRow.branch,
    baseCommit: seatRow.base_commit,
    worktreePath: seatRow.worktree_path,
    leaseId: seatRow.lease_id,
    runtime: seatRow.runtime,
    runtimeSessionId: seatRow.runtime_session_id,
    createdAt: seatRow.created_at,
    updatedAt: seatRow.updated_at,
    releasedAt: seatRow.released_at,
  };
}

/** Inserts a reserved seat. The partial unique indexes refuse a second live seat for a plan or worktree. */
export function createSeat(db: Database, input: CreateSeatInput): Seat {
  const seatId = ulid(input.now);
  db.query(
    `INSERT INTO seats (id, plan_id, session_id, cohort, status, branch, base_commit, worktree_path, lease_id,
       runtime, runtime_session_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    seatId,
    input.planId,
    input.sessionId,
    input.cohort,
    input.status ?? "reserved",
    input.branch ?? null,
    input.baseCommit ?? null,
    input.worktreePath ?? null,
    input.leaseId ?? null,
    input.runtime,
    input.runtimeSessionId,
    input.now,
    input.now,
  );
  return mustSeat(db, seatId);
}

/** Returns a seat by id, or null when it does not exist. */
export function getSeat(db: Database, seatId: string): Seat | null {
  const seatRow = rowOf<SeatRow>(db.query("SELECT * FROM seats WHERE id = ?").get(seatId));
  return seatRow === null ? null : toSeat(seatRow);
}

/** The one live seat for a plan, or null. */
export function getActiveSeatForPlan(db: Database, planId: string): Seat | null {
  const seatRow = rowOf<SeatRow>(
    db
      .query(
        "SELECT * FROM seats WHERE plan_id = ? AND released_at IS NULL AND status NOT IN ('released', 'quarantined')",
      )
      .get(planId),
  );
  return seatRow === null ? null : toSeat(seatRow);
}

/** Binds a plan to exactly one live seat. A repeat returns the seat already bound. */
export function bindSeatToPlan(db: Database, input: BindSeatToPlanInput): Seat {
  return tx(db, () => {
    const existing = getActiveSeatForPlan(db, input.planId);
    return existing ?? createSeat(db, input);
  });
}

/** Releases the seat. A repeat is a no-op that returns the released seat. */
export function releaseSeat(db: Database, seatId: string, now: number): Seat {
  db.query(
    `UPDATE seats SET status = 'released', released_at = ?, updated_at = ?
     WHERE id = ? AND released_at IS NULL`,
  ).run(now, now, seatId);
  return mustSeat(db, seatId);
}

/** Live seats in a workspace, oldest first. */
export function listActiveSeats(db: Database, workspaceId: string): Seat[] {
  const seatRows = rowsOf<SeatRow>(
    db
      .query(
        `SELECT s.* FROM seats s JOIN sessions ss ON ss.id = s.session_id
         WHERE ss.workspace_id = ? AND s.released_at IS NULL AND s.status NOT IN ('released', 'quarantined')
         ORDER BY s.created_at ASC, s.id ASC`,
      )
      .all(workspaceId),
  );
  return seatRows.map(toSeat);
}

function mustSeat(db: Database, seatId: string): Seat {
  const seat = getSeat(db, seatId);
  if (!seat) throw new ConductorError("not_found", `seat ${seatId}`);
  return seat;
}

export interface ActivateSeatInput {
  readonly sessionId: string;
  readonly leaseId: string | null;
  readonly runtime: string;
  readonly runtimeSessionId: string;
  readonly now: number;
}

/** Promotes a reserved seat to active with its launched session and lease. */
export function activateSeat(db: Database, seatId: string, input: ActivateSeatInput): Seat {
  const changed = db
    .query(
      `UPDATE seats SET session_id = ?, lease_id = ?, runtime = ?, runtime_session_id = ?,
         status = 'active', updated_at = ?
       WHERE id = ? AND released_at IS NULL AND status IN ('reserved','launching')`,
    )
    .run(input.sessionId, input.leaseId, input.runtime, input.runtimeSessionId, input.now, seatId).changes;
  if (changed !== 1) throw new ConductorError("conflict", `seat ${seatId} cannot be activated`);
  return mustSeat(db, seatId);
}

/**
 * Launches the plan's own seat: a new runtime thread, its session row, a lease
 * and the active seat. A failure throws before the seat row exists and never
 * falls back to the plan's parent session.
 */
export async function allocateSeat(host: SeatHost, planId: string, options: SeatAllocationOptions = {}): Promise<Seat> {
  const plan = getPlan(host.db, planId);
  if (!plan) throw new ConductorError("not_found", `plan ${planId}`);

  const existing = getActiveSeatForPlan(host.db, planId);
  if (existing && existing.status !== "reserved" && existing.status !== "launching") return existing;

  const planSession = getSession(host.db, plan.session_id);
  if (!planSession) throw new ConductorError("not_found", `session ${plan.session_id}`);
  const workspace = rowOf<{ id: string; root_path: string }>(
    host.db.query("SELECT id, root_path FROM workspaces WHERE id = ?").get(planSession.workspace_id),
  );
  if (!workspace) throw new ConductorError("not_found", `workspace ${planSession.workspace_id}`);
  if (!host.runtime.createSession) {
    throw new ConductorError(
      "policy_denied",
      "the runtime cannot create a seat session; refusing to reuse the parent session",
    );
  }

  const seed = host.renderSeatSeed?.(planId) ?? {
    title: `Contract: ${plan.contract_key ?? plan.title}`,
    message: "Reply with exactly: ready",
  };
  const createdSession = await host.runtime.createSession(
    { id: workspace.id, rootPath: workspace.root_path },
    { title: seed.title, message: seed.message },
  );
  const seatSession = upsertSession(host.db, {
    workspaceId: workspace.id,
    runtime: host.runtime.id,
    runtimeSessionId: createdSession.id,
    now: host.now,
  });
  markSessionAttached(host.db, seatSession.id, host.now);
  const lease = acquireLease(host.db, {
    sessionId: seatSession.id,
    ownerId: host.ownerId ?? "seat",
    ttlMs: host.config.daemon.leaseTtlMs,
    now: host.now,
  });
  if (!lease) throw new ConductorError("conflict", `session ${seatSession.id} already holds a lease`);

  const cohort = rowOf<{ cohort: string | null }>(
    host.db.query("SELECT cohort FROM plans WHERE id = ?").get(planId),
  )?.cohort;
  const seat = existing
    ? activateSeat(host.db, existing.id, {
        sessionId: seatSession.id,
        leaseId: lease.id,
        runtime: host.runtime.id,
        runtimeSessionId: createdSession.id,
        now: host.now,
      })
    : createSeat(host.db, {
        planId,
        sessionId: seatSession.id,
        cohort: cohort ?? "default",
        runtime: host.runtime.id,
        runtimeSessionId: createdSession.id,
        branch: plan.branch,
        baseCommit: plan.base_commit,
        leaseId: lease.id,
        status: "active",
        now: host.now,
      });
  if (options.worktreePath) {
    host.db
      .query("UPDATE seats SET worktree_path = ?, updated_at = ? WHERE id = ?")
      .run(options.worktreePath, host.now, seat.id);
    return mustSeat(host.db, seat.id);
  }
  try {
    const worktree = createSeatWorktree(host.db, {
      root: workspace.root_path,
      planId,
      seatId: seat.id,
      branch: plan.branch,
      baseCommit: plan.base_commit,
      now: host.now,
    });
    return worktree ? mustSeat(host.db, seat.id) : seat;
  } catch (error) {
    releaseSeat(host.db, seat.id, host.now);
    releaseLease(host.db, lease.id, host.now);
    throw error;
  }
}

/**
 * Releases the plan's live seat: the lease, the seat worktree and the row. The
 * branch is kept for the finish. Idempotent: no live seat is success.
 */
export function releasePlanSeat(db: Database, planId: string, now: number): boolean {
  const seat = getActiveSeatForPlan(db, planId);
  if (!seat || seat.releasedAt !== null) return false;
  const workspace = rowOf<{ root_path: string }>(
    db
      .query(
        `SELECT w.root_path AS root_path FROM plans p
         JOIN sessions s ON s.id = p.session_id JOIN workspaces w ON w.id = s.workspace_id
         WHERE p.id = ?`,
      )
      .get(planId),
  );
  if (seat.leaseId) releaseLease(db, seat.leaseId, now);
  if (seat.worktreePath && workspace) {
    const base = resolve(workspace.root_path, ".conductor", "worktrees");
    const path = resolve(seat.worktreePath);
    if (path.startsWith(base + sep)) {
      Bun.spawnSync(["git", "-C", workspace.root_path, "worktree", "remove", "--force", path], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (existsSync(path)) rmSync(path, { recursive: true, force: true });
      Bun.spawnSync(["git", "-C", workspace.root_path, "worktree", "prune", "--expire", "now"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      let current = dirname(path);
      while (current.startsWith(base + sep)) {
        try {
          rmdirSync(current);
        } catch {
          break;
        }
        current = dirname(current);
      }
    }
  }
  releaseSeat(db, seat.id, now);
  return true;
}
