import { z } from "zod";

/** One workspace lease: a daemon's time-bounded claim on a session. */
export const leaseRowSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  owner_id: z.string(),
  acquired_at: z.number(),
  heartbeat_at: z.number(),
  expires_at: z.number(),
  released_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type LeaseRow = z.infer<typeof leaseRowSchema>;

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
