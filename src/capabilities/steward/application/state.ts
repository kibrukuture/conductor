import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { StewardState } from "#src/capabilities/steward/application/view.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

export type {
  StewardDecisionInput,
  StewardDecisionResult,
} from "#src/capabilities/steward/application/decisions.ts";
export {
  assertFenceToken,
  findStewardDecisionByKey,
  listStewardDecisions,
  recordDecision,
  stewardIdempotencyKey,
} from "#src/capabilities/steward/application/decisions.ts";
export type { StewardAction } from "#src/capabilities/steward/domain/decision.ts";

const stateRowSchema = z.object({
  workspace_id: z.string(),
  lease_owner: z.string().nullable(),
  lease_expires_at: z.number().nullable(),
  fencing_token: z.number(),
  paused: z.number(),
  consecutive_failures: z.number(),
  last_decision_at: z.number().nullable(),
  last_plan_id: z.string().nullable(),
  last_progress_at: z.number().nullable(),
  last_progress_plan_id: z.string().nullable(),
  updated_at: z.number(),
});

type StateRow = z.infer<typeof stateRowSchema>;

const STATE_FIELDS = `workspace_id, lease_owner, lease_expires_at, fencing_token, paused,
  consecutive_failures, last_decision_at, last_plan_id, last_progress_at,
  last_progress_plan_id, updated_at`;

function mapState(stateRow: StateRow): StewardState {
  return {
    workspaceId: stateRow.workspace_id,
    leaseOwner: stateRow.lease_owner,
    leaseExpiresAt: stateRow.lease_expires_at,
    fencingToken: stateRow.fencing_token,
    paused: stateRow.paused === 1,
    consecutiveFailures: stateRow.consecutive_failures,
    lastDecisionAt: stateRow.last_decision_at,
    lastPlanId: stateRow.last_plan_id,
    lastProgressAt: stateRow.last_progress_at,
    lastProgressPlanId: stateRow.last_progress_plan_id,
    updatedAt: stateRow.updated_at,
  };
}

/**
 * Takes the workspace lease when it is free or expired. The conditional UPDATE
 * is the only writer, and it bumps the fencing token so a waking old owner
 * cannot mistake its stale token for the current one.
 */
export function acquireStewardLease(
  db: Database,
  workspaceId: string,
  owner: string,
  now: number,
  ttlMs: number,
): StewardState | null {
  return tx(db, () => {
    db.query(
      "INSERT INTO steward_state (workspace_id, updated_at) VALUES (?, ?) ON CONFLICT(workspace_id) DO NOTHING",
    ).run(workspaceId, now);
    const changed = db
      .query(
        `UPDATE steward_state
         SET lease_owner = ?, lease_expires_at = ?, fencing_token = fencing_token + 1, updated_at = ?
         WHERE workspace_id = ? AND (lease_owner IS NULL OR lease_expires_at < ?)`,
      )
      .run(owner, now + ttlMs, now, workspaceId, now).changes;
    if (changed !== 1) return null;
    return readStewardState(db, workspaceId);
  });
}

/** Extends the lease only while the recorded owner is still this owner. */
export function renewStewardLease(
  db: Database,
  workspaceId: string,
  owner: string,
  now: number,
  ttlMs: number,
): boolean {
  const changed = db
    .query(
      `UPDATE steward_state SET lease_expires_at = ?, updated_at = ?
       WHERE workspace_id = ? AND lease_owner = ?`,
    )
    .run(now + ttlMs, now, workspaceId, owner).changes;
  return changed === 1;
}

/** Releases the lease early. Expiry remains the safety net if this is skipped. */
export function releaseStewardLease(db: Database, workspaceId: string, owner: string, now: number): boolean {
  const changed = db
    .query(
      `UPDATE steward_state SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE workspace_id = ? AND lease_owner = ?`,
    )
    .run(now, workspaceId, owner).changes;
  return changed === 1;
}

export function readStewardState(db: Database, workspaceId: string): StewardState | null {
  const stateRow = checkedRow(
    stateRowSchema,
    db.query(`SELECT ${STATE_FIELDS} FROM steward_state WHERE workspace_id = ?`).get(workspaceId),
  );
  return stateRow ? mapState(stateRow) : null;
}

/** Writes the consecutive failure count that the circuit breaker reads. */
export function setStewardFailureCount(
  db: Database,
  workspaceId: string,
  token: number,
  failures: number,
  now: number,
): boolean {
  const changed = db
    .query(
      "UPDATE steward_state SET consecutive_failures = ?, updated_at = ? WHERE workspace_id = ? AND fencing_token = ?",
    )
    .run(failures, now, workspaceId, token).changes;
  return changed === 1;
}
