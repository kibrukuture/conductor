import type {
  GitHubOptions,
  LinearOptions,
  NotionOptions,
  SentryOptions,
  SlackOptions,
} from "#src/runtime/integration-types.ts";
import { ConductorError, isRecord, textOf, unknownList } from "#src/shared/core.ts";

export type {
  GitHubOptions,
  IntegrationContext,
  LinearOptions,
  NotionOptions,
  SentryOptions,
  SlackOptions,
} from "#src/runtime/integration-types.ts";

export interface Health {
  ok: boolean;
  detail?: string;
}

export interface NormalizedEvent {
  source: string;
  sourceEventId: string;
  type: "integration_task_created";
  payload: {
    task: {
      source: string;
      sourceId: string;
      title: string;
      body?: string | null;
      url?: string | null;
      priority?: number;
      dedupeKey: string;
    };
    raw: unknown;
  };
  receivedAt: number;
}

export interface ReportInput {
  title: string;
  body: string;
  url?: string;
  /** The external item id, so the adapter can post to the right issue or PR. */
  sourceId?: string;
  /** Stable key for this write, embedded as a marker so duplicates are detectable. */
  idempotencyKey?: string;
}

function withMarker(body: string, key?: string): string {
  return key ? `${body}\n\n<!-- conductor:${key} -->` : body;
}

export interface Integration {
  readonly id: string;
  fetchEvents(cursor: string | null): Promise<NormalizedEvent[]>;
  ack(cursor: string): Promise<void>;
  healthCheck(): Promise<Health>;
  /** Optional: write a status back to the external system. */
  report?(input: ReportInput): Promise<void>;
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "HttpError";
  }
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 3;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const retryable = error instanceof HttpError ? error.retryable : true;
      if (!retryable || attempt === attempts - 1) break;
      const backoff =
        error instanceof HttpError && error.retryAfterMs ? error.retryAfterMs : (options.baseMs ?? 250 * 2 ** attempt);
      await sleep(backoff);
    }
  }
  throw lastError;
}

function recordOf(input: unknown): Record<string, unknown> {
  return isRecord(input) ? input : {};
}

function stringOrNull(input: unknown): string | null {
  return typeof input === "string" ? input : null;
}

function recordList(input: unknown): Record<string, unknown>[] {
  return Array.isArray(input) ? input.filter(isRecord) : [];
}

async function requestJson(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<unknown> {
  const response = await fetchImpl(url, init);
  if (!response.ok) {
    const retryAfter = Number(response.headers.get("retry-after") ?? "0");
    throw new HttpError(
      response.status,
      `${init.method ?? "GET"} ${url} failed: ${response.status}`,
      retryAfter > 0 ? retryAfter * 1000 : undefined,
    );
  }
  return response.json();
}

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
    this.teamId = options.teamId;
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
    if (body.errors) throw new ConductorError("internal", "Linear GraphQL error", body.errors);
    const nodes = recordList(recordOf(recordOf(body.data).issues).nodes);
    return nodes.map((node) => {
      const id = textOf(node.id);
      const updatedAt = textOf(node.updatedAt);
      return {
        source: this.id,
        sourceEventId: `issue:${id}:${updatedAt}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: id,
            title: `${textOf(node.identifier ?? id)}: ${textOf(node.title ?? "(untitled)")}`,
            body: stringOrNull(node.description),
            url: stringOrNull(node.url),
            priority: Number(node.priority ?? 0),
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
      const id = textOf(issue.id);
      const firstSeen = textOf(issue.firstSeen ?? issue.lastSeen ?? "");
      const metadata = recordOf(issue.metadata);
      return {
        source: this.id,
        sourceEventId: `issue:${id}:${firstSeen}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: id,
            title: textOf(issue.title ?? `Sentry issue ${id}`),
            body: [
              textOf(issue.culprit ?? ""),
              metadata.value ? textOf(metadata.value) : "",
              metadata.filename ? `at ${textOf(metadata.filename)}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            url: stringOrNull(issue.permalink),
            priority: Number(issue.count ?? 0),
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

export class SlackIntegration implements Integration {
  readonly id = "slack";
  private fetchImpl: typeof fetch;
  private now: () => number;
  private baseUrl: string;
  private token: string;
  private channel: string;
  private taskCreation: boolean;
  private cursor: string | null = null;

  constructor(options: SlackOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.baseUrl = options.baseUrl ?? "https://slack.com";
    this.token = options.token;
    this.channel = options.channel;
    this.taskCreation = options.taskCreation ?? false;
  }

  async fetchEvents(cursor: string | null): Promise<NormalizedEvent[]> {
    if (!this.taskCreation) return [];
    const oldest = cursor ?? this.cursor;
    const url = `${this.baseUrl}/api/conversations.history?channel=${encodeURIComponent(this.channel)}${
      oldest ? `&oldest=${encodeURIComponent(oldest)}` : ""
    }`;
    const body = recordOf(
      await withRetry(() => requestJson(this.fetchImpl, url, { headers: { Authorization: `Bearer ${this.token}` } })),
    );
    if (body.ok === false) throw new ConductorError("internal", `Slack error: ${textOf(body.error)}`);
    return recordList(body.messages).map((message) => {
      const ts = textOf(message.ts);
      return {
        source: this.id,
        sourceEventId: `${this.channel}:${ts}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: `${this.channel}:${ts}`,
            title: textOf(message.text ?? "Slack request").slice(0, 120),
            body: textOf(message.text ?? ""),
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
    return recordList(body.results).map((page) => {
      const id = textOf(page.id);
      const edited = textOf(page.last_edited_time ?? "");
      const properties = recordOf(page.properties);
      const titleParts: string[] = [];
      for (const property of unknownList(Object.values(properties))) {
        if (!isRecord(property)) continue;
        for (const entry of unknownList(property.title)) {
          const text = isRecord(entry) ? entry.plain_text : undefined;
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
            url: stringOrNull(page.url),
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

export class GitHubIntegration implements Integration {
  readonly id = "github";
  private fetchImpl: typeof fetch;
  private now: () => number;
  private baseUrl: string;
  private token: string;
  private owner: string;
  private repo: string;
  private cursor: string | null = null;

  constructor(options: GitHubOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.baseUrl = options.baseUrl ?? "https://api.github.com";
    this.token = options.token;
    this.owner = options.owner;
    this.repo = options.repo;
  }

  async fetchEvents(cursor: string | null): Promise<NormalizedEvent[]> {
    const since = cursor ?? this.cursor;
    const url = `${this.baseUrl}/repos/${this.owner}/${this.repo}/issues?state=all&per_page=50${
      since ? `&since=${encodeURIComponent(since)}` : ""
    }`;
    const body = recordList(
      await withRetry(() =>
        requestJson(this.fetchImpl, url, {
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json" },
        }),
      ),
    );
    return body.map((issue) => {
      const number = Number(issue.number);
      const updated = textOf(issue.updated_at ?? "");
      const isPr = !!issue.pull_request;
      return {
        source: this.id,
        sourceEventId: `${isPr ? "pr" : "issue"}:${number}:${updated}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: `${this.repo}#${number}`,
            title: `${isPr ? "PR" : "Issue"} #${number}: ${textOf(issue.title)}`,
            body: stringOrNull(issue.body),
            url: stringOrNull(issue.html_url),
            priority: 0,
            dedupeKey: `github:${this.owner}/${this.repo}:${isPr ? "pr" : "issue"}:${number}:${updated}`,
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

  async report(input: ReportInput): Promise<void> {
    const number = Number((input.sourceId ?? "").split("#").pop());
    if (!Number.isInteger(number) || number <= 0) {
      throw new ConductorError("invalid_input", "github write-back needs a source issue number");
    }
    await withRetry(() =>
      requestJson(this.fetchImpl, `${this.baseUrl}/repos/${this.owner}/${this.repo}/issues/${number}/comments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          body: withMarker(
            `${input.title}\n\n${input.body}${input.url ? `\n\n${input.url}` : ""}`,
            input.idempotencyKey,
          ),
        }),
      }),
    );
  }

  async healthCheck(): Promise<Health> {
    try {
      await requestJson(this.fetchImpl, `${this.baseUrl}/repos/${this.owner}/${this.repo}`, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json" },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : textOf(error) };
    }
  }
}

import {
  decodeGitHubOptions,
  decodeLinearOptions,
  decodeNotionOptions,
  decodeSentryOptions,
  decodeSlackOptions,
} from "#src/runtime/integration-options.ts";

export function createIntegration(id: string, options: Record<string, unknown>): Integration {
  switch (id) {
    case "linear":
      return new LinearIntegration(decodeLinearOptions(options));
    case "sentry":
      return new SentryIntegration(decodeSentryOptions(options));
    case "slack":
      return new SlackIntegration(decodeSlackOptions(options));
    case "notion":
      return new NotionIntegration(decodeNotionOptions(options));
    case "github":
      return new GitHubIntegration(decodeGitHubOptions(options));
    default:
      throw new ConductorError("invalid_input", `unknown integration: ${id}`);
  }
}
