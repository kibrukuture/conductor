import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { OutboxRow } from "#src/engine/domain/types.ts";
import { outboxRowSchema } from "#src/engine/domain/types.ts";
import { mustExist, row as rowOf, rows as rowsOf, toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";

const getIntegrationCursorRowSchema = z.object({ cursor: z.string().nullable() });

const listPoliciesRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  rules_json: z.string(),
  enabled: z.number(),
});

export function enqueueOutbox(
  db: Database,
  input: { topic: string; payload: unknown; dedupeKey?: string; availableAt?: number; now: number },
): boolean {
  const change = db
    .query(
      `INSERT OR IGNORE INTO outbox (id, topic, payload_json, status, attempts, available_at, dedupe_key, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    )
    .run(
      ulid(),
      input.topic,
      toJson(input.payload),
      input.availableAt ?? input.now,
      input.dedupeKey ?? null,
      input.now,
      input.now,
    );
  return change.changes === 1;
}

export function getOutbox(db: Database, id: string): OutboxRow | null {
  return checkedRow(outboxRowSchema, db.query("SELECT * FROM outbox WHERE id = ?").get(id)) ?? null;
}

export function claimOutbox(db: Database, input: { now: number; lockMs: number }): OutboxRow | null {
  return tx(db, () => {
    const row = checkedRow(
      outboxRowSchema,
      db
        .query("SELECT * FROM outbox WHERE status = 'pending' AND available_at <= ? ORDER BY created_at LIMIT 1")
        .get(input.now),
    );
    if (!row) return null;
    const change = db
      .query(
        "UPDATE outbox SET status = 'processing', locked_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(input.now + input.lockMs, input.now, row.id);
    if (change.changes !== 1) return null;
    return mustExist(getOutbox(db, row.id), "row");
  });
}

export function completeOutbox(db: Database, id: string, now: number): void {
  db.query("UPDATE outbox SET status = 'done', locked_until = NULL, updated_at = ? WHERE id = ?").run(now, id);
}

export function retryOutbox(
  db: Database,
  input: { id: string; error: string; availableAt: number; now: number; maxAttempts: number },
): "pending" | "failed" {
  const row = getOutbox(db, input.id);
  if (!row) return "failed";
  if (row.attempts >= input.maxAttempts) {
    db.query(
      "UPDATE outbox SET status = 'failed', last_error = ?, locked_until = NULL, updated_at = ? WHERE id = ?",
    ).run(input.error, input.now, input.id);
    return "failed";
  }
  db.query(
    "UPDATE outbox SET status = 'pending', last_error = ?, available_at = ?, next_retry_at = ?, locked_until = NULL, updated_at = ? WHERE id = ?",
  ).run(input.error, input.availableAt, input.availableAt, input.now, input.id);
  return "pending";
}

/** A deliberately cancelled run completes its event; it is not a failure. */
export function markOutboxCancelled(db: Database, id: string, now: number): void {
  db.query(
    "UPDATE outbox SET status = 'cancelled', locked_until = NULL, next_retry_at = NULL, dead_letter_reason = NULL, updated_at = ? WHERE id = ?",
  ).run(now, id);
}

/** A deterministic handler failure stops here with the payload still on the row. */
export function deadLetterOutbox(db: Database, input: { id: string; reason: string; now: number }): void {
  db.query(
    "UPDATE outbox SET status = 'dead_letter', last_error = ?, dead_letter_reason = ?, locked_until = NULL, next_retry_at = NULL, updated_at = ? WHERE id = ?",
  ).run(input.reason, input.reason, input.now, input.id);
}

export function recoverOutbox(db: Database, now: number): number {
  return db
    .query(
      "UPDATE outbox SET status = 'pending', locked_until = NULL, updated_at = ? WHERE status = 'processing' AND locked_until <= ?",
    )
    .run(now, now).changes;
}

export function listOutbox(db: Database, status?: OutboxRow["status"]): OutboxRow[] {
  if (status)
    return checkedRows(
      outboxRowSchema,
      db.query("SELECT * FROM outbox WHERE status = ? ORDER BY created_at").all(status),
    );
  return checkedRows(outboxRowSchema, db.query("SELECT * FROM outbox ORDER BY created_at").all());
}

// ------------------------------------------------------- integration cursors

export function getIntegrationCursor(db: Database, integration: string): string | null {
  const row = checkedRow(
    getIntegrationCursorRowSchema,
    db.query("SELECT cursor FROM integration_cursors WHERE integration = ?").get(integration),
  );
  return row?.cursor ?? null;
}

export function setIntegrationCursor(db: Database, integration: string, cursor: string, now: number): void {
  const isExisting = checkedRow(
    idRowSchema,
    db.query("SELECT id FROM integration_cursors WHERE integration = ?").get(integration),
  );
  if (isExisting) {
    db.query("UPDATE integration_cursors SET cursor = ?, updated_at = ? WHERE id = ?").run(cursor, now, isExisting.id);
  } else {
    db.query(
      "INSERT INTO integration_cursors (id, integration, cursor, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(ulid(), integration, cursor, now, now);
  }
}

// -------------------------------------------------------------------- policies

export function upsertPolicy(
  db: Database,
  input: { workspaceId: string; name: string; rules: unknown; enabled?: boolean; now: number },
): void {
  const isExisting = checkedRow(
    idRowSchema,
    db.query("SELECT id FROM policies WHERE workspace_id = ? AND name = ?").get(input.workspaceId, input.name),
  );
  if (isExisting) {
    db.query("UPDATE policies SET rules_json = ?, enabled = ?, updated_at = ? WHERE id = ?").run(
      toJson(input.rules),
      input.enabled === false ? 0 : 1,
      input.now,
      isExisting.id,
    );
  } else {
    db.query(
      "INSERT INTO policies (id, workspace_id, name, rules_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      ulid(),
      input.workspaceId,
      input.name,
      toJson(input.rules),
      input.enabled === false ? 0 : 1,
      input.now,
      input.now,
    );
  }
}

export function listPolicies(
  db: Database,
  workspaceId: string,
): { id: string; name: string; rules_json: string; enabled: number }[] {
  return checkedRows(
    listPoliciesRowSchema,
    db
      .query("SELECT id, name, rules_json, enabled FROM policies WHERE workspace_id = ? ORDER BY name")
      .all(workspaceId),
  );
}

// ------------------------------------------------------------------- counters

/** Running runs across every plan in one workspace, for the concurrency cap. */
