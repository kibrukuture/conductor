import { ConductorError } from "#src/shared/core.ts";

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

export interface IntegrationContext {
  fetch?: typeof fetch;
  now?: () => number;
  baseUrl?: string;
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

export interface LinearOptions extends IntegrationContext {
  token: string;
  teamId?: string;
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
    const body = (await withRetry(() =>
      requestJson(this.fetchImpl, `${this.baseUrl}/graphql`, {
        method: "POST",
        headers: { Authorization: this.token, "content-type": "application/json" },
        body: JSON.stringify({ query, variables: { after, teamId: this.teamId } }),
      }),
    )) as { data?: { issues?: { nodes?: Record<string, unknown>[] } }; errors?: unknown };
    if (body.errors) throw new ConductorError("internal", "Linear GraphQL error", body.errors);
    const nodes = body.data?.issues?.nodes ?? [];
    return nodes.map((node) => {
      const id = String(node.id);
      const updatedAt = String(node.updatedAt);
      return {
        source: this.id,
        sourceEventId: `issue:${id}:${updatedAt}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: id,
            title: `${node.identifier ?? id}: ${node.title ?? "(untitled)"}`,
            body: (node.description as string | null) ?? null,
            url: (node.url as string | null) ?? null,
            priority: Number(node.priority ?? 0),
            dedupeKey: `linear:issue:${id}:${updatedAt}`,
          },
          raw: node,
        },
        receivedAt: this.now(),
      };
    });
  }

  async ack(cursor: string): Promise<void> {
    this.cursor = cursor;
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
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export interface SentryOptions extends IntegrationContext {
  token: string;
  org: string;
  project: string;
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
    const body = (await withRetry(() =>
      requestJson(this.fetchImpl, url, { headers: { Authorization: `Bearer ${this.token}` } }),
    )) as Record<string, unknown>[];
    return (Array.isArray(body) ? body : []).map((issue) => {
      const id = String(issue.id);
      const firstSeen = String(issue.firstSeen ?? issue.lastSeen ?? "");
      const metadata = (issue.metadata ?? {}) as Record<string, unknown>;
      return {
        source: this.id,
        sourceEventId: `issue:${id}:${firstSeen}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: id,
            title: String(issue.title ?? `Sentry issue ${id}`),
            body: [
              String(issue.culprit ?? ""),
              metadata.value ? String(metadata.value) : "",
              metadata.filename ? `at ${String(metadata.filename)}` : "",
            ]
              .filter(Boolean)
              .join("\n"),
            url: (issue.permalink as string | null) ?? null,
            priority: Number(issue.count ?? 0),
            dedupeKey: `sentry:issue:${id}:${firstSeen}`,
          },
          raw: issue,
        },
        receivedAt: this.now(),
      };
    });
  }

  async ack(cursor: string): Promise<void> {
    this.cursor = cursor;
  }

  async healthCheck(): Promise<Health> {
    try {
      await requestJson(this.fetchImpl, `${this.baseUrl}/api/0/projects/${this.org}/${this.project}/`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export interface SlackOptions extends IntegrationContext {
  token: string;
  channel: string;
  taskCreation?: boolean;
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
    const body = (await withRetry(() =>
      requestJson(this.fetchImpl, url, { headers: { Authorization: `Bearer ${this.token}` } }),
    )) as { ok?: boolean; error?: string; messages?: Record<string, unknown>[] };
    if (body.ok === false) throw new ConductorError("internal", `Slack error: ${body.error}`);
    return (body.messages ?? []).map((message) => {
      const ts = String(message.ts);
      return {
        source: this.id,
        sourceEventId: `${this.channel}:${ts}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: `${this.channel}:${ts}`,
            title: String(message.text ?? "Slack request").slice(0, 120),
            body: String(message.text ?? ""),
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

  async ack(cursor: string): Promise<void> {
    this.cursor = cursor;
  }

  async healthCheck(): Promise<Health> {
    try {
      await requestJson(this.fetchImpl, `${this.baseUrl}/api/auth.test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}` },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export interface NotionOptions extends IntegrationContext {
  token: string;
  databaseId: string;
  writeEnabled?: boolean;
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
    const body = (await withRetry(() =>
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
    )) as { results?: Record<string, unknown>[] };
    return (body.results ?? []).map((page) => {
      const id = String(page.id);
      const edited = String(page.last_edited_time ?? "");
      const properties = (page.properties ?? {}) as Record<string, { title?: { plain_text?: string }[] }>;
      const title =
        Object.values(properties)
          .flatMap((property) => property.title ?? [])
          .map((t) => t.plain_text ?? "")
          .join("")
          .trim() || `Notion page ${id}`;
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
            url: (page.url as string | null) ?? null,
            priority: 0,
            dedupeKey: `notion:${id}:${edited}`,
          },
          raw: page,
        },
        receivedAt: this.now(),
      };
    });
  }

  async ack(cursor: string): Promise<void> {
    this.cursor = cursor;
  }

  async healthCheck(): Promise<Health> {
    try {
      await requestJson(this.fetchImpl, `${this.baseUrl}/v1/users/me`, {
        headers: { Authorization: `Bearer ${this.token}`, "Notion-Version": "2022-06-28" },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  get canWrite(): boolean {
    return this.writeEnabled;
  }
}

export interface GitHubOptions extends IntegrationContext {
  token: string;
  owner: string;
  repo: string;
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
    const body = (await withRetry(() =>
      requestJson(this.fetchImpl, url, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json" },
      }),
    )) as Record<string, unknown>[];
    return (Array.isArray(body) ? body : []).map((issue) => {
      const number = Number(issue.number);
      const updated = String(issue.updated_at ?? "");
      const isPr = !!issue.pull_request;
      return {
        source: this.id,
        sourceEventId: `${isPr ? "pr" : "issue"}:${number}:${updated}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: `${this.repo}#${number}`,
            title: `${isPr ? "PR" : "Issue"} #${number}: ${issue.title ?? ""}`,
            body: (issue.body as string | null) ?? null,
            url: (issue.html_url as string | null) ?? null,
            priority: 0,
            dedupeKey: `github:${this.owner}/${this.repo}:${isPr ? "pr" : "issue"}:${number}:${updated}`,
          },
          raw: issue,
        },
        receivedAt: this.now(),
      };
    });
  }

  async ack(cursor: string): Promise<void> {
    this.cursor = cursor;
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
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }
}

export function createIntegration(id: string, options: Record<string, unknown>): Integration {
  switch (id) {
    case "linear":
      return new LinearIntegration(options as unknown as LinearOptions);
    case "sentry":
      return new SentryIntegration(options as unknown as SentryOptions);
    case "slack":
      return new SlackIntegration(options as unknown as SlackOptions);
    case "notion":
      return new NotionIntegration(options as unknown as NotionOptions);
    case "github":
      return new GitHubIntegration(options as unknown as GitHubOptions);
    default:
      throw new ConductorError("invalid_input", `unknown integration: ${id}`);
  }
}
