import type { Database } from "bun:sqlite";
import { enqueueOutbox, indexFor } from "../../../engine/domain";
import { mustExist, toJson, ulid } from "../../../shared/core";
import { tx } from "../../../shared/db";
import type { EventRow } from "../domain/event";
import { insertEventIfAbsent, selectEvent, selectEventByDedupeKey } from "./event-store";

/** Inserts an event once by source id, indexes it, and queues its outbox topic. */
export function ingestEvent(
  db: Database,
  input: {
    source: string;
    sourceEventId: string;
    type: string;
    payload: unknown;
    receivedAt?: number;
    sessionId?: string | null;
    now: number;
  },
): { inserted: boolean; event: EventRow } {
  return tx(db, () => {
    const dedupeKey = `${input.source}:${input.sourceEventId}`;
    const id = ulid();
    const inserted = insertEventIfAbsent(db, {
      id,
      source: input.source,
      sourceEventId: input.sourceEventId,
      type: input.type,
      payloadJson: toJson(input.payload),
      receivedAt: input.receivedAt ?? input.now,
      dedupeKey,
      sessionId: input.sessionId ?? null,
      now: input.now,
    });
    if (inserted === 0) return { inserted: false, event: selectEventByDedupeKey(db, dedupeKey) };
    indexFor(db, "event", id, `${input.type} ${toJson(input.payload).slice(0, 500)}`, input.now);
    enqueueOutbox(db, {
      topic: `event:${input.type}`,
      payload: { eventId: id },
      dedupeKey: `outbox:event:${dedupeKey}`,
      now: input.now,
    });
    return { inserted: true, event: mustExist(selectEvent(db, id), "row") };
  });
}
