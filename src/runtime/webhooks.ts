import { createHmac, timingSafeEqual } from "node:crypto";
import { assertNever } from "#src/shared/core.ts";
import type { NormalizedEvent } from "#src/runtime/integrations.ts";
import { decodeWebhook, type WebhookPayload } from "#src/runtime/payloads.ts";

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
    const parsed: unknown = JSON.parse(rawBody);
    if (typeof parsed === "object" && parsed !== null) {
      const type = "type" in parsed ? parsed.type : null;
      const challenge = "challenge" in parsed ? parsed.challenge : null;
      if (type === "url_verification" && typeof challenge === "string") return challenge;
    }
  } catch {
    // not JSON
  }
  return null;
}

function parse(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    return null;
  }
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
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

function linear(payload: Extract<WebhookPayload, { provider: "linear" }>["value"], now: number): NormalizedEvent[] {
  const issue = payload.data;
  if (!issue) return [];
  const id = String(issue.id);
  const updatedAt = issue.updatedAt ?? "";
  return [
    taskEvent({
      source: "linear",
      sourceId: id,
      title: `${issue.identifier ?? id}: ${issue.title ?? "(untitled)"}`,
      body: issue.description ?? null,
      url: issue.url ?? null,
      priority: issue.priority ?? 0,
      dedupeKey: `linear:issue:${id}:${updatedAt}`,
      raw: issue,
      now,
    }),
  ];
}

function sentry(payload: Extract<WebhookPayload, { provider: "sentry" }>["value"], now: number): NormalizedEvent[] {
  const issue = payload.data?.issue;
  if (!issue) return [];
  const id = String(issue.id);
  return [
    taskEvent({
      source: "sentry",
      sourceId: id,
      title: issue.title ?? `Sentry issue ${id}`,
      body: [issue.culprit, issue.metadata?.value ?? issue.metadata?.parsed].filter(Boolean).join("\n"),
      url: issue.permalink ?? null,
      dedupeKey: `sentry:issue:${id}:${issue.firstSeen ?? ""}`,
      raw: issue,
      now,
    }),
  ];
}

function slack(payload: Extract<WebhookPayload, { provider: "slack" }>["value"], now: number): NormalizedEvent[] {
  if (payload.type !== "event_callback") return [];
  const event = payload.event;
  if (!event?.ts || !event.channel) return [];
  const channel = event.channel;
  const ts = event.ts;
  return [
    taskEvent({
      source: "slack",
      sourceId: `${channel}:${ts}`,
      title: (event.text ?? "Slack request").slice(0, 120),
      body: event.text ?? "",
      dedupeKey: `slack:${channel}:${ts}`,
      raw: event,
      now,
    }),
  ];
}

function github(
  payload: Extract<WebhookPayload, { provider: "github" }>["value"],
  headers: Headers,
  now: number,
): NormalizedEvent[] {
  const githubRecord = payload.pull_request ?? payload.issue;
  if (!githubRecord) return [];
  const kind = payload.pull_request ? "pr" : "issue";
  const number = githubRecord.number;
  const repo = payload.repository?.full_name ?? "repo";
  return [
    taskEvent({
      source: "github",
      sourceId: `${repo}#${number}`,
      title: `${kind === "pr" ? "PR" : "Issue"} #${number}: ${githubRecord.title ?? ""}`,
      body: githubRecord.body ?? null,
      url: githubRecord.html_url ?? null,
      dedupeKey: `github:${repo}:${kind}:${number}:${githubRecord.updated_at ?? ""}`,
      raw: { event: headers.get("x-github-event"), item: githubRecord },
      now,
    }),
  ];
}

function notionTitle(properties: Record<string, unknown> | undefined): string {
  if (!properties) return "";
  const parts: string[] = [];
  for (const property of Object.values(properties)) {
    if (!isRecord(property) || !Array.isArray(property["title"])) continue;
    for (const part of property["title"]) {
      if (isRecord(part) && typeof part["plain_text"] === "string") parts.push(part["plain_text"]);
    }
  }
  return parts.join("").trim();
}

function notion(payload: Extract<WebhookPayload, { provider: "notion" }>["value"], now: number): NormalizedEvent[] {
  const page = payload.page;
  if (!page) return [];
  const id = page.id;
  const title = notionTitle(page.properties) || `Notion page ${id}`;
  return [
    taskEvent({
      source: "notion",
      sourceId: id,
      title,
      body: null,
      url: page.url ?? null,
      dedupeKey: `notion:${id}:${page.last_edited_time ?? ""}`,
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
  const webhookPayload = decodeWebhook(integration, body);
  if (!webhookPayload) return [];
  switch (webhookPayload.provider) {
    case "linear":
      return linear(webhookPayload.value, now);
    case "sentry":
      return sentry(webhookPayload.value, now);
    case "slack":
      return slack(webhookPayload.value, now);
    case "github":
      return github(webhookPayload.value, headers, now);
    case "notion":
      return notion(webhookPayload.value, now);
    default:
      return assertNever(webhookPayload);
  }
}
