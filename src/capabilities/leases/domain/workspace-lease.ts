import { z } from "zod";

/** One workspace lease: a daemon's time-bounded claim on a session. */
export const leaseRowSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  owner_id: z.string(),
  acquired_at: z.number().int(),
  heartbeat_at: z.number().int(),
  expires_at: z.number().int(),
  released_at: z.number().int().nullable(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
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
