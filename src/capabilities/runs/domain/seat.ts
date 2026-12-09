export type SeatStatus = "reserved" | "launching" | "active" | "waiting" | "released" | "quarantined";

export interface Seat {
  readonly id: string;
  readonly planId: string;
  readonly sessionId: string;
  readonly cohort: string;
  readonly status: SeatStatus;
  readonly branch: string | null;
  readonly baseCommit: string | null;
  readonly worktreePath: string | null;
  readonly leaseId: string | null;
  readonly runtime: string;
  readonly runtimeSessionId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly releasedAt: number | null;
}
