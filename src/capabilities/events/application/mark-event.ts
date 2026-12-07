import type { Database } from "bun:sqlite";
import { markFailed, markProcessed } from "#src/capabilities/events/application/event-store.ts";

export function markEventProcessed(db: Database, eventId: string, now: number): void {
  markProcessed(db, eventId, now);
}

export function markEventFailed(db: Database, eventId: string, error: string, now: number): void {
  markFailed(db, eventId, error, now);
}
