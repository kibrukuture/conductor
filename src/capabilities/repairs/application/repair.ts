import type { Database } from "bun:sqlite";
import type {
  RepairAction,
  RepairEntity,
  RepairHost,
  RepairOutcome,
  RepairRequest,
  RepairRow,
  RepairRule,
} from "#src/capabilities/repairs/domain/repair.ts";
import { audit, transition } from "#src/engine/domain/audit.ts";
import { ConductorError, mustExist, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";

const REPAIR_ACTIONS: ReadonlySet<string> = new Set<RepairAction>([
  "rebind",
  "retry-verify",
  "complete",
  "unblock",
  "retry-final",
  "reopen",
  "abandon",
  "retry",
  "adopt-merge",
  "reload",
  "drain",
]);

export function isRepairAction(actionText: string): actionText is RepairAction {
  return REPAIR_ACTIONS.has(actionText);
}

export function isRepairEntity(entityText: string | undefined): entityText is RepairEntity {
  return entityText === "step" || entityText === "plan" || entityText === "finish" || entityText === "daemon";
}

const RULES: Record<RepairEntity, Partial<Record<RepairAction, RepairRule>>> = {
  step: {
    rebind: { from: ["blocked", "unverified", "stale"], to: "verifying" },
    "retry-verify": { from: ["blocked", "unverified", "stale"], to: "verifying" },
    complete: { from: ["running", "ready", "blocked", "verifying"], to: "done" },
    unblock: { from: ["blocked"], to: "ready" },
  },
  plan: {
    "retry-final": {
      from: ["blocked"],
      to: "active",
      fields: { final_check_status: "pending", final_check_attempts: 0 },
    },
    reopen: { from: ["blocked", "paused"], to: "active" },
    abandon: { from: ["draft", "awaiting_approval", "active", "blocked", "paused"], to: "cancelled" },
  },
  finish: {
    retry: { from: ["failed", "waiting"], to: "pending" },
    "adopt-merge": { from: ["waiting", "failed"], to: "merged" },
  },
  daemon: {
    reload: { from: ["ready", "starting", "stopped"], to: "starting" },
    drain: { from: ["ready", "starting"], to: "draining" },
  },
};

function readStatus(db: Database, entity: RepairEntity, entityId: string): string | null {
  if (entity === "step") {
    return rowOf<{ status: string }>(db.query("SELECT status FROM steps WHERE id = ?").get(entityId))?.status ?? null;
  }
  if (entity === "plan") {
    return rowOf<{ status: string }>(db.query("SELECT status FROM plans WHERE id = ?").get(entityId))?.status ?? null;
  }
  if (entity === "finish") {
    return (
      rowOf<{ status: string }>(
        db.query("SELECT finish_status AS status FROM plan_finish WHERE plan_id = ?").get(entityId),
      )?.status ?? null
    );
  }
  return (
    rowOf<{ status: string }>(db.query("SELECT status FROM daemon_instances WHERE id = ?").get(entityId))?.status ??
    null
  );
}

function guardedUpdate(db: Database, entity: RepairEntity, entityId: string, rule: RepairRule, now: number): number {
  if (entity === "step" || entity === "plan") {
    const table = entity === "step" ? "steps" : "plans";
    return transition(db, table, entityId, [...rule.from], rule.to, rule.fields ?? {}, now) ? 1 : 0;
  }
  const placeholders = rule.from.map(() => "?").join(", ");
  if (entity === "finish") {
    return db
      .query(
        `UPDATE plan_finish SET finish_status = ?, updated_at = ? WHERE plan_id = ? AND finish_status IN (${placeholders})`,
      )
      .run(rule.to, now, entityId, ...rule.from).changes;
  }
  return db
    .query(`UPDATE daemon_instances SET status = ?, updated_at = ? WHERE id = ? AND status IN (${placeholders})`)
    .run(rule.to, now, entityId, ...rule.from).changes;
}

function latestRepair(db: Database, request: RepairRequest, toStatus: string): RepairRow | null {
  return rowOf<RepairRow>(
    db
      .query(
        `SELECT * FROM repairs
         WHERE entity_type = ? AND entity_id = ? AND action = ? AND to_status = ?
         ORDER BY attempt DESC LIMIT 1`,
      )
      .get(request.entity, request.entityId, request.action, toStatus),
  );
}

function nextAttempt(db: Database, request: RepairRequest, fromStatus: string, toStatus: string): number {
  const row = rowOf<{ n: number }>(
    db
      .query(
        `SELECT COALESCE(MAX(attempt), 0) + 1 AS n FROM repairs
         WHERE entity_type = ? AND entity_id = ? AND action = ? AND from_status = ? AND to_status = ?`,
      )
      .get(request.entity, request.entityId, request.action, fromStatus, toStatus),
  );
  return row?.n ?? 1;
}

/**
 * One guarded repair. The action table decides the legal from and the target;
 * the update and the repairs row commit together. A replay returns the first
 * row and changes nothing.
 */
export function repair(host: RepairHost, request: RepairRequest): RepairOutcome {
  if (request.actor.trim().length === 0) throw new ConductorError("invalid_input", "a repair needs a non-empty actor");
  if (request.reason.trim().length === 0)
    throw new ConductorError("invalid_input", "a repair needs a non-empty reason");
  const rule = RULES[request.entity][request.action];
  if (!rule) {
    throw new ConductorError("invalid_input", `action ${request.action} does not apply to ${request.entity}`);
  }
  const fromStatus = readStatus(host.db, request.entity, request.entityId);
  if (!fromStatus) throw new ConductorError("not_found", `${request.entity} ${request.entityId}`);
  if (fromStatus === rule.to) {
    const existing = latestRepair(host.db, request, rule.to);
    if (existing) return { status: "replayed", repair: existing };
  }
  if (!rule.from.includes(fromStatus)) {
    throw new ConductorError(
      "conflict",
      `${request.entity} ${request.entityId} is ${fromStatus}; ${request.action} needs ${rule.from.join(" or ")}`,
    );
  }
  const now = host.now;
  return tx(host.db, () => {
    const changed = guardedUpdate(host.db, request.entity, request.entityId, rule, now);
    if (changed !== 1) {
      throw new ConductorError("conflict", `${request.entity} ${request.entityId} changed while repairing`);
    }
    const attempt = nextAttempt(host.db, request, fromStatus, rule.to);
    const id = ulid(now);
    host.db
      .query(
        `INSERT INTO repairs
         (id, entity_type, entity_id, action, from_status, to_status, actor, reason, attempt, evidence_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        request.entity,
        request.entityId,
        request.action,
        fromStatus,
        rule.to,
        request.actor,
        request.reason,
        attempt,
        toJson({ ...request.evidence, at: now }),
        now,
        now,
      );
    audit(
      host.db,
      now,
      request.actor,
      "repair.applied",
      request.entity,
      request.entityId,
      { status: fromStatus },
      {
        status: rule.to,
        action: request.action,
        reason: request.reason,
        attempt,
      },
    );
    return {
      status: "repaired",
      repair: mustExist(rowOf<RepairRow>(host.db.query("SELECT * FROM repairs WHERE id = ?").get(id)), "row"),
    };
  });
}
