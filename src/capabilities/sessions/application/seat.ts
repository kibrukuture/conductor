import type { Database } from "bun:sqlite";
import type { Seat, SeatStatus } from "#src/capabilities/sessions/domain/seat.ts";
import { ConductorError, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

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
  const seatRow = rowOf<SeatRow>(db.query("SELECT * FROM seats WHERE plan_id = ? AND released_at IS NULL").get(planId));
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
         WHERE ss.workspace_id = ? AND s.released_at IS NULL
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
