/** One workspace lease: a daemon's time-bounded claim on a session. */
export interface LeaseRow {
  id: string;
  session_id: string;
  owner_id: string;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
  released_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface AcquireLeaseInput {
  sessionId: string;
  ownerId: string;
  ttlMs: number;
  now: number;
}

export interface HeartbeatLeaseInput {
  leaseId: string;
  ownerId: string;
  ttlMs: number;
  now: number;
}
