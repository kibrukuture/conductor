import { z } from "zod";
import { requirePayload } from "#src/runtime/payloads-support.ts";
import { decode } from "#src/shared/schema.ts";
export { jsonShape } from "#src/runtime/payloads-support.ts";

import { jsonShape } from "#src/runtime/payloads-support.ts";

export interface McpReply {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown } | undefined;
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
  readonly description?: string | undefined;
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
  readonly resource?: string | undefined;
  readonly authorization_servers?: string[] | undefined;
}

const resourceMetadataSchema = z.object({
  resource: z.string().optional(),
  authorization_servers: z.array(z.string()).optional(),
});

export interface OAuthServerMetadata {
  readonly issuer?: string | undefined;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly registration_endpoint?: string | undefined;
  readonly scopes_supported?: string[] | undefined;
  readonly code_challenge_methods_supported?: string[] | undefined;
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
  readonly client_secret?: string | undefined;
}

const registrationSchema = z.object({
  client_id: z.string(),
  client_secret: z.string().optional(),
});

export interface OAuthTokenPayload {
  readonly access_token: string;
  readonly token_type?: string | undefined;
  readonly refresh_token?: string | undefined;
  readonly expires_in?: number | undefined;
  readonly scope?: string | undefined;
}

const tokenSchema = z.object({
  access_token: z.string(),
  token_type: z.string().optional(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  scope: z.string().optional(),
});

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
export function numberOf(input: unknown): number | undefined {
  return typeof input === "number" && Number.isFinite(input) ? input : undefined;
}

/** Request headers from any HeadersInit form, so no spread of a Headers object. */
export function headersRecord(init?: ConstructorParameters<typeof Headers>[0]): Record<string, string> {
  if (init === undefined) return {};
  return Object.fromEntries(new Headers(init).entries());
}


export * from "#src/runtime/payloads-webhooks.ts";
export * from "#src/runtime/payloads-t3.ts";
