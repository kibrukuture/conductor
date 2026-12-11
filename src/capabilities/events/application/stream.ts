import type { Database } from "bun:sqlite";
import { getIntegrationCursor, setIntegrationCursor } from "#src/engine/domain.ts";
import type { RuntimeAdapter, RuntimeEvent } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import type { Logger } from "#src/shared/logging.ts";

/** The engine state an event stream reads. */
export interface StreamHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly logger: Logger;
  ingestRuntimeEvent(event: RuntimeEvent, now?: number): boolean;
  processOutbox(limit: number): Promise<number>;
}

/**
 * Consume a push event stream when the runtime has one, so the daemon reacts
 * to turn events instead of polling for them. Reconnects with a one second
 * backoff until stopped.
 */
export class EventStream {
  private abort: AbortController | null = null;

  private readonly host: StreamHost;

  constructor(host: StreamHost) {
    this.host = host;
  }

  get streaming(): boolean {
    return this.abort !== null;
  }

  start(): void {
    if (this.abort || !this.host.runtime.capabilities().streaming) return;
    const abort = new AbortController();
    this.abort = abort;
    const cursorKey = `runtime:${this.host.runtime.id}`;
    void (async () => {
      // An agent that stays down is reported once, not on every reconnect.
      let lastError = "";
      while (!abort.signal.aborted) {
        try {
          // Resume where the last consumed event left off, across restarts.
          const cursor = getIntegrationCursor(this.host.db, cursorKey);
          for await (const event of this.host.runtime.subscribeEvents(cursor ?? undefined)) {
            if (abort.signal.aborted) break;
            lastError = "";
            this.host.ingestRuntimeEvent(event);
            await this.host.processOutbox(50);
            // The cursor marks consumption: an event we have seen is never
            // replayed, even if it could not be attributed to a session.
            setIntegrationCursor(this.host.db, cursorKey, event.sourceEventId, this.host.now);
          }
        } catch (error) {
          if (!abort.signal.aborted && String(error) !== lastError) {
            lastError = String(error);
            this.host.logger.warn("event stream error", { error: lastError });
          }
        }
        if (abort.signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, this.host.config.limits.streamReconnectMs));
      }
    })();
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
  }
}
