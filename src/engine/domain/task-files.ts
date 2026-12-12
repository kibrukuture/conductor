import { z } from "zod";
import type { Database } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

/** A file the owner handed over with an order. It lies in Conductor's own state folder. */
export interface OwnerFile {
  /** The name the owner knows it by. */
  readonly name: string;
  readonly path: string;
  readonly bytes: number;
}

const ownerFileRowSchema = z.object({ name: z.string(), path: z.string(), bytes: z.number() });

export function addTaskFiles(db: Database, taskId: string, files: readonly OwnerFile[], now: number): void {
  const insertQuery = db.query(
    "INSERT INTO task_files (task_id, position, name, path, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const [position, file] of files.entries())
    insertQuery.run(taskId, position, file.name, file.path, file.bytes, now);
}

export function listTaskFiles(db: Database, taskId: string): OwnerFile[] {
  return checkedRows(
    ownerFileRowSchema,
    db.query("SELECT name, path, bytes FROM task_files WHERE task_id = ? ORDER BY position").all(taskId),
  );
}

/** The files behind the order a plan came from: every step of it may need them. */
export function listPlanFiles(db: Database, planId: string): OwnerFile[] {
  return checkedRows(
    ownerFileRowSchema,
    db
      .query(
        `SELECT f.name, f.path, f.bytes FROM task_files f JOIN tasks t ON t.id = f.task_id
         WHERE t.plan_id = ? ORDER BY t.created_at, f.position`,
      )
      .all(planId),
  );
}
