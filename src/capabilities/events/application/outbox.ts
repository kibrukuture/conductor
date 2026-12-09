import type { Database } from "bun:sqlite";
import { ingestEvent } from "#src/capabilities/events/application/ingest-event.ts";
import { markEventProcessed } from "#src/capabilities/events/application/mark-event.ts";
import { getEvent } from "#src/capabilities/events/application/read-events.ts";
import type { EventRow } from "#src/capabilities/events/domain/event.ts";
import { claimOutbox, completeOutbox, retryOutbox } from "#src/engine/domain.ts";
import type { SessionRow } from "#src/engine/rows.ts";
import type { Integration, NormalizedEvent } from "#src/runtime/integrations.ts";
import type { RuntimeEvent } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { isNetworkError, isRecord, parseJson, row as rowOf } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import type { Logger } from "#src/shared/logging.ts";

/** The engine state an outbox drain reads. */
export interface OutboxHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly logger: Logger;
  readonly handlers: Record<string, (event: EventRow, now: number) => void>;
  readonly integrations: Integration[];
  notifyApproval(approvalId: string): Promise<void>;
  deliverWriteBack(planId: string, taskId: string): Promise<void>;
}

/** Maps a runtime event type onto the internal event vocabulary. */
export function normalizeRuntimeType(type: string): string {
  const t = type.toLowerCase();
  if (t.includes("permission") || t.includes("approval")) return "permission_requested";
  if (t.includes("question") || t.includes("form") || t.includes("elicitation")) return "question_asked";
  if (t.includes("idle")) return "session_idle";
  // An interrupted or cancelled turn is not a failed attempt. It must be
  // classified before the failure branch, or a steer exhausts the step.
  if (t.includes("interrupt") || t.includes("cancel")) return "run_interrupted";
  if (t.includes("error") || t.includes("failed") || t.includes("failure")) return "run_failed";
  if (t.includes("turn") || t.includes("message") || t.includes("completed") || t.includes("done"))
    return "turn_completed";
  if (t.includes("session") && (t.includes("start") || t.includes("creat") || t.includes("active")))
    return "session_started";
  if (t.includes("lease")) return "lease_lost";
  if (t.includes("kill") || t.includes("stop")) return "kill_switch";
  return "runtime.unknown";
}

function extractSessionId(payload: Record<string, unknown>): string | null {
  // Prefer the runtime's own id: stored events also carry the conductor session
  // id, and a replayed event must still resolve to its runtime session.
  const runtimeId = payload["runtimeSessionId"] ?? payload["runtimeSessionID"];
  if (typeof runtimeId === "string") return runtimeId;
  const direct = payload["sessionId"] ?? payload["sessionID"] ?? payload["threadId"];
  if (typeof direct === "string") return direct;
  const nested = isRecord(payload["session"]) ? payload["session"] : undefined;
  if (nested && typeof nested["id"] === "string") return nested["id"];
  const properties = isRecord(payload["properties"]) ? payload["properties"] : undefined;
  if (properties && typeof properties["sessionID"] === "string") return properties["sessionID"];
  return null;
}

export function ingestRuntimeEvent(db: Database, event: RuntimeEvent, now: number): boolean {
  const runtimeSessionId = extractSessionId(event.payload);
  if (!runtimeSessionId) return false;
  const session = rowOf<SessionRow>(
    db.query("SELECT * FROM sessions WHERE runtime = ? AND runtime_session_id = ?").get(event.source, runtimeSessionId),
  );
  if (!session) return false;
  const type = normalizeRuntimeType(event.type);
  ingestEvent(db, {
    source: event.source,
    sourceEventId: event.sourceEventId,
    type,
    payload: { ...event.payload, sessionId: session.id, runtimeSessionId },
    receivedAt: event.receivedAt,
    sessionId: session.id,
    now,
  });
  return true;
}

export function ingestIntegrationEvent(db: Database, event: NormalizedEvent, now: number): boolean {
  return ingestEvent(db, {
    source: event.source,
    sourceEventId: event.sourceEventId,
    type: event.type,
    payload: event.payload,
    receivedAt: event.receivedAt,
    now,
  }).inserted;
}

export async function processOutbox(host: OutboxHost, limit = host.config.tuning.outboxBatch): Promise<number> {
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    const now = host.now;
    const row = claimOutbox(host.db, { now, lockMs: 30_000 });
    if (!row) break;
    const payload = parseJson<{ eventId?: string; approvalId?: string; planId?: string; taskId?: string }>(
      row.payload_json,
      {},
    );
    if (row.topic === "integration.write_back" && payload.planId && payload.taskId) {
      try {
        await host.deliverWriteBack(payload.planId, payload.taskId);
        completeOutbox(host.db, row.id, now);
        processed++;
      } catch (error) {
        const offline = isNetworkError(error);
        // A network outage is not a failed attempt: wait it out, never dead-letter.
        const backoff = offline
          ? host.config.retry.offlineMs
          : Math.min(host.config.retry.maxMs, host.config.retry.baseMs * 2 ** (row.attempts - 1));
        retryOutbox(host.db, {
          id: row.id,
          error: error instanceof Error ? error.message : String(error),
          availableAt: now + backoff,
          now,
          maxAttempts: offline ? Number.MAX_SAFE_INTEGER : host.config.retry.maxAttempts,
        });
      }
      continue;
    }
    if (payload.approvalId && !payload.eventId) {
      try {
        await host.notifyApproval(payload.approvalId);
        completeOutbox(host.db, row.id, now);
        processed++;
      } catch (error) {
        const offline = isNetworkError(error);
        // A network outage is not a failed attempt: wait it out, never dead-letter.
        const backoff = offline
          ? host.config.retry.offlineMs
          : Math.min(host.config.retry.maxMs, host.config.retry.baseMs * 2 ** (row.attempts - 1));
        retryOutbox(host.db, {
          id: row.id,
          error: error instanceof Error ? error.message : String(error),
          availableAt: now + backoff,
          now,
          maxAttempts: offline ? Number.MAX_SAFE_INTEGER : host.config.retry.maxAttempts,
        });
      }
      continue;
    }
    const event = payload.eventId ? getEvent(host.db, payload.eventId) : null;
    try {
      if (event && event.status !== "processed") {
        tx(host.db, () => {
          host.handlers[event.type]?.(event, now);
          markEventProcessed(host.db, event.id, now);
          completeOutbox(host.db, row.id, now);
        });
      } else {
        completeOutbox(host.db, row.id, now);
      }
      processed++;
    } catch (error) {
      const backoff = Math.min(60_000, 500 * 2 ** (row.attempts - 1));
      retryOutbox(host.db, {
        id: row.id,
        error: error instanceof Error ? error.message : String(error),
        availableAt: now + backoff,
        now,
        maxAttempts: 10,
      });
      host.logger.error("outbox handler failed", { outboxId: row.id, error: String(error) });
    }
  }
  return processed;
}
