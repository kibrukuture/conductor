import type { Database } from "bun:sqlite";
import { getIntegrationCursor, setIntegrationCursor } from "#src/engine/domain.ts";
import type { Integration, NormalizedEvent } from "#src/runtime/integrations.ts";
import { isRecord, textOf } from "#src/shared/core.ts";

/** The state one integration poll reads. */
export interface IntegrationPollHost {
  readonly db: Database;
  readonly now: number;
  ingestIntegrationEvent(event: NormalizedEvent, now?: number): boolean;
}

/** Fetches new events from one integration and advances its cursor. */
export async function pollIntegration(host: IntegrationPollHost, integration: Integration): Promise<number> {
  const cursor = getIntegrationCursor(host.db, integration.id);
  const events = await integration.fetchEvents(cursor);
  let newest = cursor;
  for (const event of events) {
    host.ingestIntegrationEvent(event);
    const raw = isRecord(event.payload.raw) ? event.payload.raw : {};
    const candidate =
      raw["updatedAt"] ?? raw["lastSeen"] ?? raw["ts"] ?? raw["last_edited_time"] ?? raw["updated_at"] ?? null;
    const cursorCandidate = textOf(candidate);
    if (cursorCandidate.length > 0 && (newest === null || cursorCandidate > newest)) newest = cursorCandidate;
  }
  if (newest && newest !== cursor) {
    await integration.ack(newest);
    setIntegrationCursor(host.db, integration.id, newest, host.now);
  }
  return events.length;
}
