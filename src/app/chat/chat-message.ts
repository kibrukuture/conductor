import { z } from "zod";
import type { TaskRow } from "#src/engine/rows.ts";
import { ulid } from "#src/shared/core.ts";
import type { Database } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const chatMessageSchema = z.object({
  id: z.string(),
  author: z.enum(["owner", "conductor"]),
  body: z.string(),
  /** Set when the message is an order: the work is drawn in its place. */
  task_id: z.string().nullable(),
  created_at: z.number(),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

const MESSAGE_LIMIT = 60;

export function addChatMessage(
  db: Database,
  message: Pick<ChatMessage, "author" | "body"> & { readonly taskId?: string | null; readonly now: number },
): string {
  const id = ulid();
  db.query("INSERT INTO chat_messages (id, author, body, task_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
    id,
    message.author,
    message.body,
    message.taskId ?? null,
    message.now,
  );
  return id;
}

/** A message first read as a question turned out to be an order. */
export function linkChatMessage(db: Database, messageId: string, taskId: string): void {
  db.query("UPDATE chat_messages SET task_id = ? WHERE id = ?").run(taskId, messageId);
}

/** The latest messages, oldest first. */
export function listChatMessages(db: Database): ChatMessage[] {
  const query = `SELECT * FROM chat_messages ORDER BY created_at DESC, rowid DESC LIMIT ${MESSAGE_LIMIT}`;
  return checkedRows(chatMessageSchema, db.query(query).all()).toReversed();
}

/** Orders given on the command line belong in the chat too, at the moment they were given. */
export function addMissingOrders(db: Database, tasks: readonly TaskRow[]): void {
  const knownIds = new Set(listChatMessages(db).map((message) => message.task_id));
  for (const task of tasks) {
    if (knownIds.has(task.id)) continue;
    addChatMessage(db, { author: "owner", body: task.title, taskId: task.id, now: task.created_at });
  }
}

/** Open orders stay: they are still being built. */
export function clearChatMessages(db: Database, openTasks: readonly TaskRow[]): void {
  db.query(`DELETE FROM chat_messages WHERE task_id IS NULL OR task_id NOT IN (SELECT value FROM json_each(?))`).run(
    JSON.stringify(openTasks.map((task) => task.id)),
  );
}
