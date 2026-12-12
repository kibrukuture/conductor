import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { RepairRequest, RepairRow } from "#src/capabilities/repairs/domain/repair.ts";
import { repairRowSchema } from "#src/capabilities/repairs/domain/repair.ts";
import type { RepairStepFacts } from "#src/capabilities/truth/index.ts";
import { audit } from "#src/engine/domain/audit.ts";
import { mustExist, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";

const readStepFactsRowSchema = z.object({ key: z.string(), branch: z.string().nullable(), root_path: z.string() });

export function readStepFacts(db: Database, stepId: string): RepairStepFacts | null {
  const row = checkedRow(
    readStepFactsRowSchema,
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

export function latestRepair(db: Database, request: RepairRequest, toStatus: string): RepairRow | null {
  return checkedRow(
    repairRowSchema,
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
  const row = checkedRow(
    countRowSchema,
    db
      .query(
        `SELECT COALESCE(MAX(attempt), 0) + 1 AS n FROM repairs
         WHERE entity_type = ? AND entity_id = ? AND action = ? AND from_status = ? AND to_status = ?`,
      )
      .get(request.entity, request.entityId, request.action, fromStatus, toStatus),
  );
  return row?.n ?? 1;
}

export function recordRepair(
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
  return mustExist(checkedRow(repairRowSchema, db.query("SELECT * FROM repairs WHERE id = ?").get(id)), "row");
}
