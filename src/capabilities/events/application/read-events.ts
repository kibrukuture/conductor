import type { Database } from "bun:sqlite";
import { selectEvent, selectEvents } from "#src/capabilities/events/application/event-store.ts";
import type { EventRow } from "#src/capabilities/events/domain/event.ts";

export function getEvent(db: Database, id: string): EventRow | null {
  return selectEvent(db, id);
}

export function listEvents(db: Database, limit = 100): EventRow[] {
  return selectEvents(db, limit);
}
