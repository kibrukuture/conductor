import type { Database } from "bun:sqlite";
import { z } from "zod";
import { latestRepair, recordRepair } from "#src/capabilities/repairs/application/repair-record.ts";
import { completeStep, rebindStep } from "#src/capabilities/repairs/application/repair-step.ts";
import type {
  RepairAction,
  RepairEntity,
  RepairHost,
  RepairOutcome,
  RepairRequest,
  RepairRule,
} from "#src/capabilities/repairs/domain/repair.ts";
import { transition } from "#src/engine/domain/audit.ts";
import { ConductorError, oneOf, row as rowOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const rowStatusRowSchema = z.object({ status: z.string() });

const REPAIR_ACTIONS: readonly RepairAction[] = [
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
];

const REPAIR_ENTITIES: readonly RepairEntity[] = ["step", "plan", "finish", "daemon"];

export function repairActionOf(actionText: string): RepairAction | undefined {
  return oneOf(actionText, REPAIR_ACTIONS);
}

export function repairEntityOf(entityText: string | undefined): RepairEntity | undefined {
  return oneOf(entityText, REPAIR_ENTITIES);
}

const RULES: Record<RepairEntity, Partial<Record<RepairAction, RepairRule>>> = {
  step: {
    rebind: { from: ["unverified", "stale"], to: "done" },
    "retry-verify": {
      from: ["blocked", "unverified", "stale"],
      to: "verifying",
      fields: { verify_next_at: null, transient_started_at: null },
    },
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
    return rowStatus(db.query("SELECT status FROM steps WHERE id = ?").get(entityId));
  }
  if (entity === "plan") {
    return rowStatus(db.query("SELECT status FROM plans WHERE id = ?").get(entityId));
  }
  if (entity === "finish") {
    return rowStatus(db.query("SELECT finish_status AS status FROM plan_finish WHERE plan_id = ?").get(entityId));
  }
  return rowStatus(db.query("SELECT status FROM daemon_instances WHERE id = ?").get(entityId));
}

function rowStatus(row: unknown): string | null {
  return checkedRow(rowStatusRowSchema, row)?.status ?? null;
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
  if (request.entity === "step" && request.action === "complete") {
    return completeStep(host, request, rule, fromStatus, now);
  }
  if (request.entity === "step" && request.action === "rebind") {
    return rebindStep(host, request, rule, fromStatus, now);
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
