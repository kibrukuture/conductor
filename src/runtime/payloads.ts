import { z } from "zod";
import { decode } from "#src/shared/schema.ts";

export { jsonShape } from "#src/runtime/payloads-support.ts";

import { jsonShape } from "#src/runtime/payloads-support.ts";

const recordSchema = z.record(z.string(), jsonShape);

/** Any JSON object, decoded at the boundary rather than cast. */
export function recordOf(input: unknown): Record<string, unknown> {
  const parsed = decode(recordSchema, input);
  return parsed.ok ? parsed.value : {};
}

export { decodeWebhook, type WebhookPayload } from "#src/runtime/payloads-webhooks.ts";
