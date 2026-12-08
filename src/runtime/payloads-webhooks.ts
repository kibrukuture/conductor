import { jsonShape } from "#src/runtime/payloads-support.ts";
import { decode } from "#src/shared/schema.ts";
import { z } from "zod";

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

