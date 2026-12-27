import type { z } from "zod";
import { recordOf } from "#src/runtime/payloads.ts";
import { ConductorError, textOf, unknownList } from "#src/shared/core.ts";
import { contentOf, decodeMcpReply, decodeToolCall, numberOf } from "#test/mcp-replies.ts";

/** A fetch double with the real fetch signature and no cast. */
export function fetchDouble(
  handler: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>,
): typeof fetch {
  const fn = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => handler(input, init);
  fn.preconnect = fetch.preconnect;
  return fn;
}

/** A ConductorError from an unknown catch value, narrowed by instanceof. */
export function errorOf(input: unknown): ConductorError {
  if (input instanceof ConductorError) return input;
  throw new Error(`expected ConductorError, got ${String(input)}`);
}

/** An HTTP JSON body as a record, decoded rather than cast. */
export async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  return recordOf(await response.json());
}

/** The tool-call result of an MCP reply, decoded at the boundary. */
export function toolResultOf(reply: unknown): { content: { type?: string; text: string }[]; isError: boolean } {
  const decoded = decodeMcpReply(reply);
  const call = decodeToolCall(decoded ? decoded.result : reply);
  return { content: contentOf(call?.content ?? []), isError: call?.isError === true };
}

/** Request headers as a record, decoded rather than cast. */
export function headersOf(init: { headers?: unknown } | undefined): Record<string, string> {
  const headers = recordOf(init?.headers ?? {});
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

/** A JSON value decoded with an explicit schema, so a test never casts a body. */
export function decoded<T>(input: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new Error(`unexpected shape: ${parsed.error.message}`);
  return parsed.data;
}

/** JSON text decoded to a record without an assertion. */
export function jsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  return recordOf(parsed);
}

export function recordIn(record: Record<string, unknown>, key: string): Record<string, unknown> {
  return recordOf(record[key]);
}

export function listIn(record: Record<string, unknown>, key: string): unknown[] {
  return unknownList(record[key]);
}

export function numberIn(record: Record<string, unknown>, key: string, fallback = 0): number {
  return numberOf(record[key]) ?? fallback;
}

export function textIn(record: Record<string, unknown>, key: string): string {
  return textOf(record[key]);
}

export function recordsOf(value: unknown): Record<string, unknown>[] {
  return unknownList(value).map((entry) => recordOf(entry));
}

/** The rejection a promise produced, or null when it fulfilled. */
export async function rejectionOf(operation: Promise<unknown>): Promise<unknown> {
  try {
    await operation;
    return null;
  } catch (error) {
    return error;
  }
}

/** The message of a thrown value, without losing Error messages to JSON. */
export function messageOf(input: unknown): string {
  return input instanceof Error ? input.message : textOf(input);
}
