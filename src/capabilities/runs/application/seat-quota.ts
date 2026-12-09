import type { Database } from "bun:sqlite";
import { row as rowOf } from "#src/shared/core.ts";

export interface SeatQuotaInput {
  readonly db: Database;
  readonly workspaceId: string;
  readonly cohort: string;
  readonly maxActiveSeats: number;
  readonly cohortQuota: number;
}

export type SeatQuotaVerdict =
  | { readonly ok: true; readonly workspaceSeats: number; readonly cohortSeats: number }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly workspaceSeats: number;
      readonly cohortSeats: number;
    };

const LIVE_RUN_STATES = ["queued", "running", "uncertain"] as const;

function countLiveSeats(db: Database, workspaceId: string, cohort: string | null): number {
  const cohortMatch = cohort === null ? "" : "AND s.cohort = ?";
  const params = cohort === null ? [workspaceId] : [workspaceId, cohort];
  return (
    rowOf<{ n: number }>(
      db
        .query(
          `SELECT COUNT(*) AS n FROM seats s JOIN sessions ss ON ss.id = s.session_id
           WHERE ss.workspace_id = ? AND s.released_at IS NULL AND s.status IN ('launching','active')
             ${cohortMatch}
             AND EXISTS (SELECT 1 FROM runs r WHERE r.session_id = s.session_id
                         AND r.status IN (?, ?, ?))`,
        )
        .get(...params, ...LIVE_RUN_STATES),
    )?.n ?? 0
  );
}

/**
 * The workspace and cohort seat quotas. A seat counts only while it is launching
 * or active and has a live run; a draft or a released seat does not.
 */
export function checkSeatQuota(input: SeatQuotaInput): SeatQuotaVerdict {
  const workspaceSeats = countLiveSeats(input.db, input.workspaceId, null);
  const cohortSeats = countLiveSeats(input.db, input.workspaceId, input.cohort);
  if (workspaceSeats >= input.maxActiveSeats) {
    return {
      ok: false,
      reason: `workspace seat quota ${workspaceSeats}/${input.maxActiveSeats} reached`,
      workspaceSeats,
      cohortSeats,
    };
  }
  if (cohortSeats >= input.cohortQuota) {
    return {
      ok: false,
      reason: `cohort ${input.cohort} quota ${cohortSeats}/${input.cohortQuota} reached`,
      workspaceSeats,
      cohortSeats,
    };
  }
  return { ok: true, workspaceSeats, cohortSeats };
}
