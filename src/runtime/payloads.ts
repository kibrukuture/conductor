import { z } from "zod";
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

export function numberOf(input: unknown): number | undefined {
  return typeof input === "number" && Number.isFinite(input) ? input : undefined;
}

/** Request headers from any HeadersInit form, so no spread of a Headers object. */
export { decodeWebhook, type WebhookPayload } from "#src/runtime/payloads-webhooks.ts";
