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
import { type RepairStepFacts, rebindStepFromTrailer } from "#src/capabilities/truth/index.ts";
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
    rebind: { from: ["unverified", "stale"], to: "done" },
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

function readStepFacts(db: Database, stepId: string): RepairStepFacts | null {
  const row = rowOf<{ key: string; branch: string | null; root_path: string }>(
    db
      .query(
        `SELECT s.key AS key, p.branch AS branch, w.root_path AS root_path
         FROM steps s
         JOIN plans p ON p.id = s.plan_id
         JOIN sessions ss ON ss.id = p.session_id
         JOIN workspaces w ON w.id = ss.workspace_id
         WHERE s.id = ?`,
      )
      .get(stepId),
  );
  if (!row) return null;
  return { stepId, key: row.key, branch: row.branch, rootPath: row.root_path };
}

function guardedUpdate(
  db: Database,
  entity: RepairEntity,
  entityId: string,
  rule: RepairRule,
  fields: Record<string, string | number | null>,
  now: number,
): number {
  if (entity === "step" || entity === "plan") {
    const table = entity === "step" ? "steps" : "plans";
    return transition(db, table, entityId, [...rule.from], rule.to, { ...rule.fields, ...fields }, now) ? 1 : 0;
  }
  const placeholders = rule.from.map(() => "?").join(", ");
  const fieldKeys = Object.keys(fields);
  const sets = ["status = ?", "updated_at = ?", ...fieldKeys.map((key) => `${key} = ?`)];
  const bindings: (string | number | null)[] = [rule.to, now, ...fieldKeys.map((key) => fields[key] ?? null)];
  if (entity === "finish") {
    sets[0] = "finish_status = ?";
    return db
      .query(`UPDATE plan_finish SET ${sets.join(", ")} WHERE plan_id = ? AND finish_status IN (${placeholders})`)
      .run(...bindings, entityId, ...rule.from).changes;
  }
  return db
    .query(`UPDATE daemon_instances SET ${sets.join(", ")} WHERE id = ? AND status IN (${placeholders})`)
    .run(...bindings, entityId, ...rule.from).changes;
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

function recordRepair(
  db: Database,
  request: RepairRequest,
  fromStatus: string,
  toStatus: string,
  evidence: Record<string, unknown>,
  now: number,
): RepairRow {
  const attempt = nextAttempt(db, request, fromStatus, toStatus);
  const id = ulid(now);
  db.query(
    `INSERT INTO repairs
     (id, entity_type, entity_id, action, from_status, to_status, actor, reason, attempt, evidence_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    request.entity,
    request.entityId,
    request.action,
    fromStatus,
    toStatus,
    request.actor,
    request.reason,
    attempt,
    toJson({ ...evidence, at: now }),
    now,
    now,
  );
  audit(
    db,
    now,
    request.actor,
    "repair.applied",
    request.entity,
    request.entityId,
    { status: fromStatus },
    {
      status: toStatus,
      action: request.action,
      reason: request.reason,
      attempt,
    },
  );
  return mustExist(rowOf<RepairRow>(db.query("SELECT * FROM repairs WHERE id = ?").get(id)), "row");
}

/**
 * One guarded repair. The action table decides the legal from and the target;
 * the update and the repairs row commit together. A replay returns the first
 * row and changes nothing. A rebind goes through the one truth rebind path, and
 * an adopted merge must carry its commit.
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
  if (request.entity === "step" && request.action === "rebind") {
    return tx(host.db, () => {
      const facts = readStepFacts(host.db, request.entityId);
      if (!facts) throw new ConductorError("not_found", `step ${request.entityId}`);
      const commit = rebindStepFromTrailer(host.db, facts, now);
      if (!commit) {
        throw new ConductorError(
          "conflict",
          `step ${request.entityId} has no reachable Conductor-Step commit; commit the work with the trailer first`,
        );
      }
      return {
        status: "repaired",
        repair: recordRepair(host.db, request, fromStatus, rule.to, { ...request.evidence, commit }, now),
      };
    });
  }
  const fields: Record<string, string | number | null> = { ...rule.fields };
  if (request.entity === "finish" && request.action === "adopt-merge") {
    const mergeCommit =
      typeof request.evidence?.["mergeCommit"] === "string" ? request.evidence["mergeCommit"].trim() : "";
    if (mergeCommit.length === 0) {
      throw new ConductorError("invalid_input", "adopt-merge needs evidence.mergeCommit");
    }
    fields["finish_merge_commit"] = mergeCommit;
    fields["finish_merged_at"] = now;
  }
  return tx(host.db, () => {
    const changed = guardedUpdate(host.db, request.entity, request.entityId, rule, fields, now);
    if (changed !== 1) {
      throw new ConductorError("conflict", `${request.entity} ${request.entityId} changed while repairing`);
    }
    return {
      status: "repaired",
      repair: recordRepair(host.db, request, fromStatus, rule.to, { ...request.evidence, ...fields }, now),
    };
  });
}
