import type { SlackOptions } from "#src/runtime/integration-types.ts";
import {
  type Health,
  type Integration,
  type NormalizedEvent,
  recordOf,
  requestJson,
  withRetry,
} from "#src/runtime/integrations/support.ts";
import { ConductorError, recordList, textOf } from "#src/shared/core.ts";

export class SlackIntegration implements Integration {
  readonly id = "slack";
  private fetchImpl: typeof fetch;
  private now: () => number;
  private baseUrl: string;
  private token: string;
  private channel: string;
  private canCreateTasks: boolean;
  private cursor: string | null = null;

  constructor(options: SlackOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.baseUrl = options.baseUrl ?? "https://slack.com";
    this.token = options.token;
    this.channel = options.channel;
    this.canCreateTasks = options.taskCreation ?? false;
  }

  async fetchEvents(cursor: string | null): Promise<NormalizedEvent[]> {
    if (!this.canCreateTasks) return [];
    const oldest = cursor ?? this.cursor;
    const url = `${this.baseUrl}/api/conversations.history?channel=${encodeURIComponent(this.channel)}${
      oldest ? `&oldest=${encodeURIComponent(oldest)}` : ""
    }`;
    const body = recordOf(
      await withRetry(() => requestJson(this.fetchImpl, url, { headers: { Authorization: `Bearer ${this.token}` } })),
    );
    if (body["ok"] === false) throw new ConductorError("internal", `Slack error: ${textOf(body["error"])}`);
    return recordList(body["messages"]).map((message) => {
      const ts = textOf(message["ts"]);
      return {
        source: this.id,
        sourceEventId: `${this.channel}:${ts}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: `${this.channel}:${ts}`,
            title: textOf(message["text"] ?? "Slack request").slice(0, 120),
            body: textOf(message["text"] ?? ""),
            url: null,
            priority: 0,
            dedupeKey: `slack:${this.channel}:${ts}`,
          },
          raw: message,
        },
        receivedAt: this.now(),
      };
    });
  }

  async notify(text: string): Promise<void> {
    await withRetry(() =>
      requestJson(this.fetchImpl, `${this.baseUrl}/api/chat.postMessage`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: this.channel, text }),
      }),
    );
  }

  ack(cursor: string): Promise<void> {
    this.cursor = cursor;
    return Promise.resolve();
  }

  async healthCheck(): Promise<Health> {
    try {
      await requestJson(this.fetchImpl, `${this.baseUrl}/api/auth.test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}` },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : textOf(error) };
    }
  }
}
