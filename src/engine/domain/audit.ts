import type { Database } from "bun:sqlite";
import { redact, toJson, ulid } from "#src/shared/core.ts";
import { publishStatus } from "#src/shared/status-bus.ts";

export function transition(
  db: Database,
  table: "plans" | "steps" | "runs" | "approvals" | "tasks",
  id: string,
  tableNames: string[],
  to: string,
  fields: Record<string, string | number | null> = {},
  now: number,
): boolean {
  const sets = ["status = ?", "updated_at = ?"];
  const bindings: (string | number | null)[] = [to, now];
  for (const [key, value] of Object.entries(fields)) {
    sets.push(`${key} = ?`);
    bindings.push(value);
  }
  const placeholders = tableNames.map(() => "?").join(", ");
  const sql = `UPDATE ${table} SET ${sets.join(", ")} WHERE id = ? AND status IN (${placeholders})`;
  const change = db.query(sql).run(...bindings, id, ...tableNames);
  return change.changes === 1;
}

export function audit(
  db: Database,
  now: number,
  actor: string,
  action: string,
  entityType: string,
  entityId: string,
  before?: unknown,
  after?: unknown,
): void {
  db.query(
    `INSERT INTO audit_log (id, actor, action, entity_type, entity_id, before_json, after_json, at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ulid(),
    actor,
    action,
    entityType,
    entityId,
    before === undefined ? null : toJson(redact(before)),
    after === undefined ? null : toJson(redact(after)),
    now,
    now,
    now,
  );
  publishStatus();
}

// ---------------------------------------------------------------- workspaces
