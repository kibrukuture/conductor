import type { Database } from "bun:sqlite";
import type { TaskRow, TaskStatus } from "#src/engine/domain/types.ts";
import { taskRowSchema } from "#src/engine/domain/types.ts";
import { mustExist, row as rowOf, rows as rowsOf, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, checkedRows } from "#src/shared/schema.ts";

export function upsertTask(
  db: Database,
  input: {
    source: string;
    sourceId: string;
    title: string;
    body?: string | null | undefined;
    url?: string | null | undefined;
    priority?: number | undefined;
    dedupeKey: string;
    now: number;
  },
): { task: TaskRow; inserted: boolean } {
  return tx(db, () => {
    const id = ulid();
    const change = db
      .query(
        `INSERT OR IGNORE INTO tasks (id, source, source_id, title, body, url, status, priority, dedupe_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.source,
        input.sourceId,
        input.title,
        input.body ?? null,
        input.url ?? null,
        input.priority ?? 0,
        input.dedupeKey,
        input.now,
        input.now,
      );
    const task = mustExist(
      checkedRow(taskRowSchema, db.query("SELECT * FROM tasks WHERE dedupe_key = ?").get(input.dedupeKey)),
      "row",
    );
    return { task, inserted: change.changes === 1 };
  });
}

export function getTask(db: Database, id: string): TaskRow | null {
  return checkedRow(taskRowSchema, db.query("SELECT * FROM tasks WHERE id = ?").get(id)) ?? null;
}

export function listTasks(db: Database, status?: TaskStatus): TaskRow[] {
  if (status)
    return checkedRows(
      taskRowSchema,
      db.query("SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, created_at").all(status),
    );
  return checkedRows(taskRowSchema, db.query("SELECT * FROM tasks ORDER BY priority DESC, created_at").all());
}

export function setTaskStatus(
  db: Database,
  id: string,
  status: TaskStatus,
  now: number,
  planId?: string | null,
): TaskRow {
  db.query("UPDATE tasks SET status = ?, plan_id = COALESCE(?, plan_id), updated_at = ? WHERE id = ?").run(
    status,
    planId ?? null,
    now,
    id,
  );
  return mustExist(getTask(db, id), "row");
}

// -------------------------------------------------------------------- budgets
