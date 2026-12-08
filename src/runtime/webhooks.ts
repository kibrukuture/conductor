import { createHmac, timingSafeEqual } from "node:crypto";
import type { NormalizedEvent } from "#src/runtime/integrations.ts";

export interface WebhookResult {
  events: NormalizedEvent[];
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Checks an HMAC-SHA256 hex signature. Accepts the `sha256=<hex>` (GitHub),
 * `v0=<hex>` (Slack) and bare `<hex>` forms. The caller composes the signed
 * string: for Slack that is `v0:<timestamp>:<body>`.
 */
export function verifySignature(secret: string, rawBody: string, signatureHeader: string | null | undefined): boolean {
  if (!secret || !signatureHeader) return false;
  const received = signatureHeader
    .trim()
    .replace(/^(?:sha256|v0)=/, "")
    .toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(received)) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqual(expected, received);
}

export function constantTimeEquals(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return safeEqual(a, b);
}

/** Slack sends a one-off challenge when a request URL is registered. */
export function extractChallenge(rawBody: string): string | null {
  try {
    const body = JSON.parse(rawBody) as { type?: string; challenge?: string };
    if (body.type === "url_verification" && typeof body.challenge === "string") return body.challenge;
  } catch {
    // not JSON
  }
  return null;
}

function parse(rawBody: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(rawBody);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function taskEvent(input: {
  source: string;
  sourceId: string;
  title: string;
  body?: string | null;
  url?: string | null;
  priority?: number;
  dedupeKey: string;
  raw: unknown;
  now: number;
}): NormalizedEvent {
  return {
    source: input.source,
    sourceEventId: input.dedupeKey,
    type: "integration_task_created",
    payload: {
      task: {
        source: input.source,
        sourceId: input.sourceId,
        title: input.title,
        body: input.body ?? null,
        url: input.url ?? null,
        priority: input.priority ?? 0,
        dedupeKey: input.dedupeKey,
      },
      raw: input.raw,
    },
    receivedAt: input.now,
  };
}

function linear(body: Record<string, any>, now: number): NormalizedEvent[] {
  const issueBody = body.data;
  if (!issueBody?.id) return [];
  const id = String(issueBody.id);
  const updatedAt = String(issueBody.updatedAt ?? "");
  return [
    taskEvent({
      source: "linear",
      sourceId: id,
      title: `${issueBody.identifier ?? id}: ${issueBody.title ?? "(untitled)"}`,
      body: issueBody.description ?? null,
      url: issueBody.url ?? null,
      priority: Number(issueBody.priority ?? 0),
      dedupeKey: `linear:issue:${id}:${updatedAt}`,
      raw: issueBody,
      now,
    }),
  ];
}

function sentry(body: Record<string, any>, now: number): NormalizedEvent[] {
  const issue = body.data?.issue;
  if (!issue?.id) return [];
  const id = String(issue.id);
  const firstSeen = String(issue.firstSeen ?? "");
  return [
    taskEvent({
      source: "sentry",
      sourceId: id,
      title: String(issue.title ?? `Sentry issue ${id}`),
      body: [issue.culprit, issue.metadata?.value ?? issue.metadata?.parsed].filter(Boolean).join("\n"),
      url: issue.permalink ?? null,
      dedupeKey: `sentry:issue:${id}:${firstSeen}`,
      raw: issue,
      now,
    }),
  ];
}

function slack(body: Record<string, any>, now: number): NormalizedEvent[] {
  if (body.type !== "event_callback") return [];
  const event = body.event;
  if (!event?.ts || !event?.channel) return [];
  const channel = String(event.channel);
  const ts = String(event.ts);
  return [
    taskEvent({
      source: "slack",
      sourceId: `${channel}:${ts}`,
      title: String(event.text ?? "Slack request").slice(0, 120),
      body: String(event.text ?? ""),
      dedupeKey: `slack:${channel}:${ts}`,
      raw: event,
      now,
    }),
  ];
}

function github(body: Record<string, any>, headers: Headers, now: number): NormalizedEvent[] {
  const eventRecord = body.issue ?? body.pull_request;
  if (!eventRecord?.number) return [];
  const kind = body.pull_request ? "pr" : "issue";
  const number = Number(eventRecord.number);
  const updatedAt = String(eventRecord.updated_at ?? "");
  const repo = body.repository?.full_name ? String(body.repository.full_name) : "repo";
  return [
    taskEvent({
      source: "github",
      sourceId: `${repo}#${number}`,
      title: `${kind === "pr" ? "PR" : "Issue"} #${number}: ${eventRecord.title ?? ""}`,
      body: eventRecord.body ?? null,
      url: eventRecord.html_url ?? null,
      dedupeKey: `github:${repo}:${kind}:${number}:${updatedAt}`,
      raw: { event: headers.get("x-github-event"), item: eventRecord },
      now,
    }),
  ];
}

function notion(body: Record<string, any>, now: number): NormalizedEvent[] {
  const page = body.page;
  if (!page?.id) return [];
  const id = String(page.id);
  const edited = String(page.last_edited_time ?? "");
  const title =
    Object.values(page.properties ?? {})
      .flatMap((property: any) => property?.title ?? [])
      .map((part: any) => part?.plain_text ?? "")
      .join("")
      .trim() || `Notion page ${id}`;
  return [
    taskEvent({
      source: "notion",
      sourceId: id,
      title,
      body: null,
      url: page.url ?? null,
      dedupeKey: `notion:${id}:${edited}`,
      raw: page,
      now,
    }),
  ];
}

/** Normalizes a provider webhook into zero or more task events. Unknown input yields []. */
export function normalizeWebhook(
  integration: string,
  headers: Headers,
  rawBody: string,
  now: number = Date.now(),
): NormalizedEvent[] {
  const body = parse(rawBody);
  if (!body) return [];
  switch (integration) {
    case "linear":
      return linear(body, now);
    case "sentry":
      return sentry(body, now);
    case "slack":
      return slack(body, now);
    case "github":
      return github(body, headers, now);
    case "notion":
      return notion(body, now);
    default:
      return [];
  }
}
