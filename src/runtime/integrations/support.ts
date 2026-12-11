import { isRecord } from "#src/shared/core.ts";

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
  url?: string | undefined;
  /** The external item id, so the adapter can post to the right issue or PR. */
  sourceId?: string | undefined;
  /** Stable key for this write, embedded as a marker so duplicates are detectable. */
  idempotencyKey?: string | undefined;
}

export function withMarker(body: string, key?: string): string {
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
  public readonly status: number;
  public readonly retryAfterMs: number | undefined;

  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.name = "HttpError";
  }
  get isRetryable(): boolean {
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
      const isRetryable = error instanceof HttpError ? error.isRetryable : true;
      if (!isRetryable || attempt === attempts - 1) break;
      const backoff =
        error instanceof HttpError && error.retryAfterMs ? error.retryAfterMs : (options.baseMs ?? 250 * 2 ** attempt);
      await sleep(backoff);
    }
  }
  throw lastError;
}

export function recordOf(input: unknown): Record<string, unknown> {
  return isRecord(input) ? input : {};
}

export function stringOrNull(input: unknown): string | null {
  return typeof input === "string" ? input : null;
}

export function recordList(input: unknown): Record<string, unknown>[] {
  return Array.isArray(input) ? input.filter(isRecord) : [];
}

export async function requestJson(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<unknown> {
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
