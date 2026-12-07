import type { Database } from "bun:sqlite";
import type { EventRow } from "../domain/event";
import { selectEvent, selectEvents } from "./event-store";

export function getEvent(db: Database, id: string): EventRow | null {
  return selectEvent(db, id);
}

export function listEvents(db: Database, limit = 100): EventRow[] {
  return selectEvents(db, limit);
}
