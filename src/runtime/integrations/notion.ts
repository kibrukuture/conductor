import type { NotionOptions } from "#src/runtime/integration-types.ts";
import {
  type Health,
  type Integration,
  type NormalizedEvent,
  recordOf,
  requestJson,
  stringOrNull,
  withRetry,
} from "#src/runtime/integrations/support.ts";
import { asRecord, recordList, textOf, unknownList } from "#src/shared/core.ts";

export class NotionIntegration implements Integration {
  readonly id = "notion";
  private fetchImpl: typeof fetch;
  private now: () => number;
  private baseUrl: string;
  private token: string;
  private databaseId: string;
  private writeEnabled: boolean;
  private cursor: string | null = null;

  constructor(options: NotionOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.baseUrl = options.baseUrl ?? "https://api.notion.com";
    this.token = options.token;
    this.databaseId = options.databaseId;
    this.writeEnabled = options.writeEnabled ?? false;
  }

  async fetchEvents(cursor: string | null): Promise<NormalizedEvent[]> {
    const since = cursor ?? this.cursor;
    const body = recordOf(
      await withRetry(() =>
        requestJson(this.fetchImpl, `${this.baseUrl}/v1/databases/${this.databaseId}/query`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "content-type": "application/json",
            "Notion-Version": "2022-06-28",
          },
          body: JSON.stringify(
            since
              ? { filter: { timestamp: "last_edited_time", last_edited_time: { after: since } }, page_size: 50 }
              : { page_size: 50 },
          ),
        }),
      ),
    );
    return recordList(body["results"]).map((page) => {
      const id = textOf(page["id"]);
      const edited = textOf(page["last_edited_time"] ?? "");
      const properties = recordOf(page["properties"]);
      const titleParts: string[] = [];
      for (const property of unknownList(Object.values(properties))) {
        const propertyRecord = asRecord(property);
        if (!propertyRecord) continue;
        for (const entry of unknownList(propertyRecord["title"])) {
          const text = asRecord(entry)?.["plain_text"];
          if (typeof text === "string") titleParts.push(text);
        }
      }
      const title = titleParts.join("").trim() || `Notion page ${id}`;
      return {
        source: this.id,
        sourceEventId: `${id}:${edited}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: id,
            title,
            body: null,
            url: stringOrNull(page["url"]),
            priority: 0,
            dedupeKey: `notion:${id}:${edited}`,
          },
          raw: page,
        },
        receivedAt: this.now(),
      };
    });
  }

  ack(cursor: string): Promise<void> {
    this.cursor = cursor;
    return Promise.resolve();
  }

  async healthCheck(): Promise<Health> {
    try {
      await requestJson(this.fetchImpl, `${this.baseUrl}/v1/users/me`, {
        headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": "2022-06-28" },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : textOf(error) };
    }
  }

  get canWrite(): boolean {
    return this.writeEnabled;
  }
}
