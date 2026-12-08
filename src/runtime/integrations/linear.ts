import type { LinearOptions } from "#src/runtime/integration-types.ts";
import {
  type Health,
  type Integration,
  type NormalizedEvent,
  type ReportInput,
  recordList,
  recordOf,
  requestJson,
  stringOrNull,
  withMarker,
  withRetry,
} from "#src/runtime/integrations/support.ts";
import { ConductorError, textOf } from "#src/shared/core.ts";

export class LinearIntegration implements Integration {
  readonly id = "linear";
  private fetchImpl: typeof fetch;
  private now: () => number;
  private baseUrl: string;
  private token: string;
  private teamId?: string;
  private cursor: string | null = null;

  constructor(options: LinearOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.baseUrl = options.baseUrl ?? "https://api.linear.app";
    this.token = options.token;
    if (options.teamId !== undefined) this.teamId = options.teamId;
  }

  async fetchEvents(cursor: string | null): Promise<NormalizedEvent[]> {
    const after = cursor ?? this.cursor;
    const query = `query Issues($after: DateTimeOrDuration, $teamId: ID) {
      issues(first: 50, filter: { updatedAt: { gt: $after }, team: { id: { eq: $teamId } } }) {
        nodes { id identifier title description url updatedAt priority }
      }
    }`;
    const body = recordOf(
      await withRetry(() =>
        requestJson(this.fetchImpl, `${this.baseUrl}/graphql`, {
          method: "POST",
          headers: { Authorization: this.token, "content-type": "application/json" },
          body: JSON.stringify({ query, variables: { after, teamId: this.teamId } }),
        }),
      ),
    );
    if (body["errors"]) throw new ConductorError("internal", "Linear GraphQL error", body["errors"]);
    const nodes = recordList(recordOf(recordOf(body["data"])["issues"])["nodes"]);
    return nodes.map((node) => {
      const id = textOf(node["id"]);
      const updatedAt = textOf(node["updatedAt"]);
      return {
        source: this.id,
        sourceEventId: `issue:${id}:${updatedAt}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: id,
            title: `${textOf(node["identifier"] ?? id)}: ${textOf(node["title"] ?? "(untitled)")}`,
            body: stringOrNull(node["description"]),
            url: stringOrNull(node["url"]),
            priority: Number(node["priority"] ?? 0),
            dedupeKey: `linear:issue:${id}:${updatedAt}`,
          },
          raw: node,
        },
        receivedAt: this.now(),
      };
    });
  }

  ack(cursor: string): Promise<void> {
    this.cursor = cursor;
    return Promise.resolve();
  }

  async report(input: ReportInput): Promise<void> {
    if (!input.sourceId) throw new ConductorError("invalid_input", "linear write-back needs a source issue id");
    const query = `mutation ConductorComment($issueId: String!, $body: String!) {
      commentCreate(input: { issueId: $issueId, body: $body }) { success }
    }`;
    await withRetry(() =>
      requestJson(this.fetchImpl, `${this.baseUrl}/graphql`, {
        method: "POST",
        headers: { Authorization: this.token, "content-type": "application/json" },
        body: JSON.stringify({
          query,
          variables: {
            issueId: input.sourceId,
            body: withMarker(
              `${input.title}\n\n${input.body}${input.url ? `\n\n${input.url}` : ""}`,
              input.idempotencyKey,
            ),
          },
        }),
      }),
    );
  }

  async healthCheck(): Promise<Health> {
    try {
      await requestJson(this.fetchImpl, `${this.baseUrl}/graphql`, {
        method: "POST",
        headers: { Authorization: this.token, "content-type": "application/json" },
        body: JSON.stringify({ query: "{ viewer { id } }" }),
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : textOf(error) };
    }
  }
}
