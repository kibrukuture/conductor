import type { SentryOptions } from "#src/runtime/integration-types.ts";
import {
  type Health,
  type Integration,
  type NormalizedEvent,
  recordList,
  recordOf,
  requestJson,
  stringOrNull,
  withRetry,
} from "#src/runtime/integrations/support.ts";
import { textOf } from "#src/shared/core.ts";

export class SentryIntegration implements Integration {
  readonly id = "sentry";
  private fetchImpl: typeof fetch;
  private now: () => number;
  private baseUrl: string;
  private token: string;
  private org: string;
  private project: string;
  private cursor: string | null = null;

  constructor(options: SentryOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.baseUrl = options.baseUrl ?? "https://sentry.io";
    this.token = options.token;
    this.org = options.org;
    this.project = options.project;
  }

  async fetchEvents(cursor: string | null): Promise<NormalizedEvent[]> {
    const after = cursor ?? this.cursor;
    const url = `${this.baseUrl}/api/0/projects/${this.org}/${this.project}/issues/?query=${encodeURIComponent(
      `is:unresolved${after ? ` lastSeen:>${after}` : ""}`,
    )}`;
    const body = recordList(
      await withRetry(() => requestJson(this.fetchImpl, url, { headers: { Authorization: `Bearer ${this.token}` } })),
    );
    return body.map((issue) => {
      const id = textOf(issue["id"]);
      const firstSeen = textOf(issue["firstSeen"] ?? issue["lastSeen"] ?? "");
      const metadata = recordOf(issue["metadata"]);
      return {
        source: this.id,
        sourceEventId: `issue:${id}:${firstSeen}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: id,
            title: textOf(issue["title"] ?? `Sentry issue ${id}`),
            body: [
              textOf(issue["culprit"] ?? ""),
              metadata["value"] ? textOf(metadata["value"]) : "",
              metadata["filename"] ? `at ${textOf(metadata["filename"])}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            url: stringOrNull(issue["permalink"]),
            priority: Number(issue["count"] ?? 0),
            dedupeKey: `sentry:issue:${id}:${firstSeen}`,
          },
          raw: issue,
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
      await requestJson(this.fetchImpl, `${this.baseUrl}/api/0/projects/${this.org}/${this.project}/`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : textOf(error) };
    }
  }
}
