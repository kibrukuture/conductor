import type { Database } from "bun:sqlite";
import { emitStewardEvent } from "#src/capabilities/steward/application/events.ts";
import type { StewardDecision } from "#src/capabilities/steward/application/view.ts";
import type { StewardAction } from "#src/capabilities/steward/domain/decision.ts";
import { STEWARD_STALL_MS } from "#src/capabilities/steward/domain/timing.ts";
import { ConductorError, hashString, mustExist, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

export interface StewardDecisionInput {
  readonly campaignId: string | null;
  readonly observedPlanId: string | null;
  readonly observedStatus: string | null;
  readonly observedFinish: string | null;
  readonly chosenPlanId: string | null;
  readonly action: StewardAction;
  readonly reason: string | null;
  readonly mergeCommit: string | null;
}

export interface StewardDecisionResult {
  readonly decision: StewardDecision;
  readonly isInserted: boolean;
}

interface DecisionRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly campaign_id: string | null;
  readonly observed_plan_id: string | null;
  readonly observed_status: string | null;
  readonly observed_finish: string | null;
  readonly chosen_plan_id: string | null;
  readonly action: string;
  readonly reason: string | null;
  readonly fencing_token: number;
  readonly idempotency_key: string;
  readonly created_at: number;
}

const DECISION_FIELDS = `id, workspace_id, campaign_id, observed_plan_id, observed_status,
  observed_finish, chosen_plan_id, action, reason, fencing_token, idempotency_key, created_at`;

function mapDecision(decisionRow: DecisionRow): StewardDecision {
  return {
    id: decisionRow.id,
    workspaceId: decisionRow.workspace_id,
    campaignId: decisionRow.campaign_id,
    observedPlanId: decisionRow.observed_plan_id,
    observedStatus: decisionRow.observed_status,
    observedFinish: decisionRow.observed_finish,
    chosenPlanId: decisionRow.chosen_plan_id,
    action: decisionRow.action,
    reason: decisionRow.reason,
    fencingToken: decisionRow.fencing_token,
    idempotencyKey: decisionRow.idempotency_key,
    createdAt: decisionRow.created_at,
  };
}

/** The decision with this key, or null when the Steward has not recorded it. */
export function findStewardDecisionByKey(
  db: Database,
  workspaceId: string,
  idempotencyKey: string,
): StewardDecision | null {
  const decisionRow = rowOf<DecisionRow>(
    db
      .query(`SELECT ${DECISION_FIELDS} FROM steward_decisions WHERE workspace_id = ? AND idempotency_key = ?`)
      .get(workspaceId, idempotencyKey),
  );
  return decisionRow ? mapDecision(decisionRow) : null;
}

/** The decision history every surface reads, newest first. */
export function listStewardDecisions(db: Database, workspaceId: string, limit = 50): StewardDecision[] {
  const boundedLimit = Math.max(1, Math.min(Math.trunc(limit), 200));
  return rowsOf<DecisionRow>(
    db
      .query(
        `SELECT ${DECISION_FIELDS} FROM steward_decisions
         WHERE workspace_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(workspaceId, boundedLimit),
  ).map(mapDecision);
}

/** The fence check. A stale token changes zero rows, so it can write neither a
 * decision nor a last-decision timestamp. The caller treats false as terminal.
 */
export function assertFenceToken(db: Database, workspaceId: string, token: number, now: number): boolean {
  const changed = db
    .query("UPDATE steward_state SET last_decision_at = ?, updated_at = ? WHERE workspace_id = ? AND fencing_token = ?")
    .run(now, now, workspaceId, token).changes;
  return changed === 1;
}

/**
 * The deterministic key makes two ticks that observe the same world produce
 * one row. A waiting or stalled observation is bucketed by minute so a long
 * wait is visible without growing the ledger on every tick.
 */
export function stewardIdempotencyKey(workspaceId: string, input: StewardDecisionInput, now: number): string {
  const reason = input.reason ?? "";
  const reasonKey =
    input.action === "stalled"
      ? `${reason}@${Math.floor(now / STEWARD_STALL_MS)}`
      : input.action === "waiting"
        ? `${reason}@${Math.floor(now / 60_000)}`
        : reason;
  const reasonHash = hashString(reasonKey);
  return [
    "steward",
    workspaceId,
    input.campaignId ?? "-",
    input.action,
    input.observedPlanId ?? "-",
    input.observedStatus ?? "-",
    input.observedFinish ?? "-",
    input.chosenPlanId ?? "-",
    input.mergeCommit ?? "-",
    reasonHash,
  ].join(":");
}

/**
 * Appends one decision under the current fence. The caller activates a plan
 * before this insert; a crash in between leaves last_plan_id null, and the next
 * tick reconstructs the handoff by calling this with the observed plan.
 */
export function recordDecision(
  db: Database,
  workspaceId: string,
  token: number,
  input: StewardDecisionInput,
  now: number,
): StewardDecisionResult {
  return tx(db, () => {
    if (!assertFenceToken(db, workspaceId, token, now)) {
      throw new ConductorError("conflict", "stale Steward fencing token");
    }
    const idempotencyKey = stewardIdempotencyKey(workspaceId, input, now);
    const isInserted =
      db
        .query(
          `INSERT INTO steward_decisions (id, workspace_id, campaign_id, observed_plan_id,
             observed_status, observed_finish, chosen_plan_id, action, reason, fencing_token,
             idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(idempotency_key) DO NOTHING`,
        )
        .run(
          ulid(now),
          workspaceId,
          input.campaignId,
          input.observedPlanId,
          input.observedStatus,
          input.observedFinish,
          input.chosenPlanId,
          input.action,
          input.reason,
          token,
          idempotencyKey,
          now,
        ).changes === 1;

    if (isInserted && (input.action === "handoff" || input.action === "awaiting_approval")) {
      db.query(
        "UPDATE steward_state SET last_plan_id = ?, updated_at = ? WHERE workspace_id = ? AND fencing_token = ?",
      ).run(input.chosenPlanId, now, workspaceId, token);
    }

    const decisionRow = mustExist(
      rowOf<DecisionRow>(
        db.query(`SELECT ${DECISION_FIELDS} FROM steward_decisions WHERE idempotency_key = ?`).get(idempotencyKey),
      ),
      "decision",
    );
    if (isInserted) {
      emitStewardEvent(db, {
        action: input.action,
        workspaceId,
        planId: input.observedPlanId ?? input.chosenPlanId,
        chosenPlanId: input.chosenPlanId,
        mergeCommit: input.mergeCommit,
        token,
        key: idempotencyKey,
        reason: input.reason,
        missing: input.action === "finish_gap" ? input.reason : null,
        now,
      });
    }
    return { decision: mapDecision(decisionRow), isInserted };
  });
}
