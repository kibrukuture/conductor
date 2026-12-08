import { z } from "zod";
import { ConductorError } from "#src/shared/core.ts";
import { decode } from "#src/shared/schema.ts";

/** Arbitrary JSON, expressed without z.any() or z.unknown(). */
const jsonShape: z.ZodType<unknown> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonShape), z.record(z.string(), jsonShape)]),
);

export interface McpReply {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

const mcpReplySchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number(),
  result: jsonShape.optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: jsonShape.optional(),
    })
    .optional(),
});

export function decodeMcpReply(input: unknown): McpReply | null {
  const parsed = decode(mcpReplySchema, input);
  if (!parsed.ok) return null;
  return parsed.value;
}

export interface McpTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

const toolListSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: jsonShape.optional(),
    }),
  ),
});

export function decodeToolList(input: unknown): McpTool[] | null {
  const parsed = decode(toolListSchema, input);
  return parsed.ok ? parsed.value.tools : null;
}

const toolCallSchema = z.object({
  isError: z.boolean().optional(),
  content: jsonShape.optional(),
});

export function decodeToolCall(input: unknown): z.infer<typeof toolCallSchema> | null {
  const parsed = decode(toolCallSchema, input);
  return parsed.ok ? parsed.value : null;
}

export interface OAuthResourceMetadata {
  readonly resource?: string;
  readonly authorization_servers?: string[];
}

const resourceMetadataSchema = z.object({
  resource: z.string().optional(),
  authorization_servers: z.array(z.string()).optional(),
});

export interface OAuthServerMetadata {
  readonly issuer?: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint?: string;
  readonly scopes_supported?: string[];
  readonly code_challenge_methods_supported?: string[];
}

const serverMetadataSchema = z.object({
  issuer: z.string().optional(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  scopes_supported: z.array(z.string()).optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
});

export interface OAuthRegistrationPayload {
  readonly client_id: string;
  readonly client_secret?: string;
}

const registrationSchema = z.object({
  client_id: z.string(),
  client_secret: z.string().optional(),
});

export interface OAuthTokenPayload {
  readonly access_token: string;
  readonly token_type?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly scope?: string;
}

const tokenSchema = z.object({
  access_token: z.string(),
  token_type: z.string().optional(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
});

function requirePayload<T>(label: string, schema: z.ZodType<T>, input: unknown): T {
  const parsed = decode(schema, input);
  if (parsed.ok) return parsed.value;
  const issue = parsed.issues[0];
  const columnName = issue && issue.path.length > 0 ? issue.path.join(".") : "(payload)";
  throw new ConductorError("invalid_input", `${label}.${columnName}: ${issue?.message ?? "invalid payload"}`);
}

export function decodeResourceMetadata(input: unknown): OAuthResourceMetadata {
  return requirePayload("oauth.resource", resourceMetadataSchema, input);
}

export function decodeServerMetadata(input: unknown): OAuthServerMetadata {
  return requirePayload("oauth.server", serverMetadataSchema, input);
}

export function decodeRegistration(input: unknown): OAuthRegistrationPayload {
  return requirePayload("oauth.registration", registrationSchema, input);
}

export function decodeToken(input: unknown): OAuthTokenPayload {
  return requirePayload("oauth.token", tokenSchema, input);
}

export interface T3ThreadPayload {
  readonly threadId?: string;
  readonly id?: string;
  readonly title?: string;
  readonly status?: string;
  readonly pendingRequestCount?: number;
  readonly updatedAt?: string;
  readonly projectId?: string;
  readonly latestRunId?: string;
  readonly activeRunId?: string | null;
  readonly worktreePath?: string | null;
  readonly messages?: readonly { readonly role?: string; readonly text?: string }[];
}

const t3ThreadSchema = z.object({
  threadId: z.string().optional(),
  id: z.string().optional(),
  title: z.string().optional(),
  status: z.string().optional(),
  pendingRequestCount: z.number().optional(),
  updatedAt: z.string().optional(),
  projectId: z.string().optional(),
  latestRunId: z.string().optional(),
  activeRunId: z.string().nullable().optional(),
  worktreePath: z.string().nullable().optional(),
  messages: z.array(z.object({ role: z.string().optional(), text: z.string().optional() })).optional(),
});

export function decodeT3Thread(input: unknown): T3ThreadPayload | null {
  const parsed = decode(t3ThreadSchema, input);
  return parsed.ok ? parsed.value : null;
}

export function decodeT3ThreadList(input: unknown): T3ThreadPayload[] | null {
  if (Array.isArray(input)) return input.map((entry) => decodeT3Thread(entry)).filter((entry) => entry !== null);
  if (typeof input === "object" && input !== null && "threads" in input) {
    const threads = input.threads;
    if (!Array.isArray(threads)) return null;
    return threads.map((entry) => decodeT3Thread(entry)).filter((entry) => entry !== null);
  }
  return null;
}

const slackSchema = z.object({
  type: z.string().optional(),
  event: z
    .object({
      ts: z.string().optional(),
      channel: z.string().optional(),
      text: z.string().optional(),
    })
    .optional(),
});

const sentrySchema = z.object({
  data: z
    .object({
      issue: z
        .object({
          id: z.union([z.string(), z.number()]),
          firstSeen: z.string().optional(),
          title: z.string().optional(),
          culprit: z.string().optional(),
          metadata: z
            .object({
              value: z.string().optional(),
              parsed: z.string().optional(),
            })
            .optional(),
          permalink: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

const githubSchema = z.object({
  issue: z
    .object({
      number: z.number(),
      title: z.string().optional(),
      body: z.string().nullable().optional(),
      html_url: z.string().optional(),
      updated_at: z.string().optional(),
    })
    .optional(),
  pull_request: z
    .object({
      number: z.number(),
      title: z.string().optional(),
      body: z.string().nullable().optional(),
      html_url: z.string().optional(),
      updated_at: z.string().optional(),
    })
    .optional(),
  repository: z.object({ full_name: z.string().optional() }).optional(),
});

const linearSchema = z.object({
  data: z
    .object({
      id: z.union([z.string(), z.number()]),
      identifier: z.string().optional(),
      title: z.string().optional(),
      description: z.string().nullable().optional(),
      url: z.string().optional(),
      priority: z.number().optional(),
      updatedAt: z.string().optional(),
    })
    .optional(),
});

const notionSchema = z.object({
  page: z
    .object({
      id: z.string(),
      url: z.string().optional(),
      last_edited_time: z.string().optional(),
      properties: z.record(z.string(), jsonShape).optional(),
    })
    .optional(),
});

export type WebhookPayload =
  | { readonly provider: "slack"; readonly value: z.infer<typeof slackSchema> }
  | { readonly provider: "sentry"; readonly value: z.infer<typeof sentrySchema> }
  | { readonly provider: "github"; readonly value: z.infer<typeof githubSchema> }
  | { readonly provider: "linear"; readonly value: z.infer<typeof linearSchema> }
  | { readonly provider: "notion"; readonly value: z.infer<typeof notionSchema> };

function webhookRecord<T>(schema: z.ZodType<T>, input: unknown): T | null {
  const parsed = decode(schema, input);
  if (!parsed.ok) {
    return null;
  }
  return parsed.value;
}

export function decodeWebhook(provider: string, input: unknown): WebhookPayload | null {
  switch (provider) {
    case "slack": {
      const payloadRecord = webhookRecord(slackSchema, input);
      return payloadRecord ? { provider: "slack", value: payloadRecord } : null;
    }
    case "sentry": {
      const payloadRecord = webhookRecord(sentrySchema, input);
      return payloadRecord ? { provider: "sentry", value: payloadRecord } : null;
    }
    case "github": {
      const payloadRecord = webhookRecord(githubSchema, input);
      return payloadRecord ? { provider: "github", value: payloadRecord } : null;
    }
    case "linear": {
      const payloadRecord = webhookRecord(linearSchema, input);
      return payloadRecord ? { provider: "linear", value: payloadRecord } : null;
    }
    case "notion": {
      const payloadRecord = webhookRecord(notionSchema, input);
      return payloadRecord ? { provider: "notion", value: payloadRecord } : null;
    }
    default:
      return null;
  }
}

const contentSchema = z.array(z.object({ type: z.string().optional(), text: z.string().optional() }));

/** MCP tool content, decoded rather than cast; only entries with text are returned. */
export function contentOf(input: unknown): { type?: string; text: string }[] {
  const parsed = decode(contentSchema, input);
  if (!parsed.ok) return [];
  const entries: { type?: string; text: string }[] = [];
  for (const entry of parsed.value) {
    if (typeof entry.text !== "string") continue;
    entries.push({ ...(entry.type === undefined ? {} : { type: entry.type }), text: entry.text });
  }
  return entries;
}

const recordSchema = z.record(z.string(), jsonShape);

/** Any JSON object, decoded at the boundary rather than cast. */
export function recordOf(input: unknown): Record<string, unknown> {
  const parsed = decode(recordSchema, input);
  return parsed.ok ? parsed.value : {};
}

const runtimeSessionSchema = z.object({
  id: z.string(),
  runtime: z.string().default("generic"),
  workspaceId: z.string().default(""),
  title: z.string().optional(),
  status: z.enum(["idle", "busy", "unknown"]).default("unknown"),
  raw: jsonShape.optional(),
});

export type RuntimeSessionPayload = z.infer<typeof runtimeSessionSchema>;

export function decodeRuntimeSessions(input: unknown): RuntimeSessionPayload[] {
  const parsed = decode(z.array(runtimeSessionSchema), input);
  return parsed.ok ? parsed.value : [];
}

export function decodeRuntimeSession(input: unknown): RuntimeSessionPayload | null {
  const parsed = decode(runtimeSessionSchema, input);
  return parsed.ok ? parsed.value : null;
}

const runtimeEventSchema = z.object({
  source: z.string(),
  sourceEventId: z.string(),
  type: z.string(),
  payload: z.record(z.string(), jsonShape),
  receivedAt: z.number(),
});

export function decodeRuntimeEvent(input: unknown): z.infer<typeof runtimeEventSchema> | null {
  const parsed = decode(runtimeEventSchema, input);
  return parsed.ok ? parsed.value : null;
}

const openCodeSessionSchema = z.object({
  id: z.string().optional(),
  sessionID: z.string().optional(),
  title: z.string().optional(),
  status: z.string().optional(),
  directory: z.string().optional(),
  updatedAt: z.string().optional(),
});

export type OpenCodeSessionPayload = z.infer<typeof openCodeSessionSchema>;

export function decodeOpenCodeSession(input: unknown): OpenCodeSessionPayload | null {
  const parsed = decode(openCodeSessionSchema, input);
  return parsed.ok ? parsed.value : null;
}

export function decodeOpenCodeSessionList(input: unknown): OpenCodeSessionPayload[] {
  if (Array.isArray(input)) return input.map(decodeOpenCodeSession).filter((entry) => entry !== null);
  const body = recordOf(input);
  const list = body.data ?? body.eventChunk;
  return Array.isArray(list) ? list.map(decodeOpenCodeSession).filter((entry) => entry !== null) : [];
}

export function decodeOpenCodeRun(input: unknown): { id?: string; messageID?: string } {
  const parsed = decode(z.object({ id: z.string().optional(), messageID: z.string().optional() }), input);
  return parsed.ok ? parsed.value : {};
}

/** A T3 thread reply, either bare or wrapped in `thread`. */
export function decodeT3ThreadReply(input: unknown): T3ThreadPayload | null {
  const body = recordOf(input);
  return decodeT3Thread(body.thread ?? input);
}

export function decodeT3ThreadReplyList(input: unknown): T3ThreadPayload[] {
  if (Array.isArray(input)) return decodeT3ThreadList(input) ?? [];
  const body = recordOf(input);
  return decodeT3ThreadList(body.threads ?? []) ?? [];
}

const t3MessageSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
  runId: z.string().optional(),
  status: z.string().optional(),
});

export type T3MessagePayload = z.infer<typeof t3MessageSchema>;

export function decodeT3Messages(input: unknown): T3MessagePayload[] {
  const body = recordOf(input);
  const parsed = decode(z.array(t3MessageSchema), body.items ?? []);
  return parsed.ok ? parsed.value : [];
}

export interface T3PollPayload {
  readonly thread?: T3ThreadPayload;
  readonly recentRuns: readonly { readonly runId?: string; readonly status?: string }[];
}

export function decodeT3Poll(input: unknown): T3PollPayload {
  const body = recordOf(input);
  const runs = decode(
    z.array(z.object({ runId: z.string().optional(), status: z.string().optional() })),
    body.recentRuns ?? [],
  );
  return {
    ...(body.thread === undefined ? {} : { thread: decodeT3Thread(body.thread) ?? undefined }),
    recentRuns: runs.ok ? runs.value : [],
  };
}

export interface T3RefPayload {
  readonly threadId?: string;
  readonly runId?: string;
}

export function decodeT3Ref(input: unknown): T3RefPayload {
  const parsed = decode(z.object({ threadId: z.string().optional(), runId: z.string().optional() }), input);
  return parsed.ok ? parsed.value : {};
}

/** A numeric JSON field, or undefined when it is not a number. */
export function numberOf(input: unknown): number | undefined {
  return typeof input === "number" && Number.isFinite(input) ? input : undefined;
}

/** Request headers from any HeadersInit form, so no spread of a Headers object. */
export function headersRecord(init?: ConstructorParameters<typeof Headers>[0]): Record<string, string> {
  if (init === undefined) return {};
  return Object.fromEntries(new Headers(init).entries());
}
