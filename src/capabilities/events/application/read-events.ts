import type { Database } from "bun:sqlite";
import { selectEvent, selectEvents } from "../adapters/event-repository";
import type { EventRow } from "../domain/event";

export function getEvent(db: Database, id: string): EventRow | null {
  return selectEvent(db, id);
}

export function listEvents(db: Database, limit = 100): EventRow[] {
  return selectEvents(db, limit);
}
