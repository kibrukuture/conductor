import { z } from "zod";
import type {
  GitHubOptions,
  LinearOptions,
  NotionOptions,
  SentryOptions,
  SlackOptions,
} from "#src/runtime/integration-types.ts";
import { ConductorError } from "#src/shared/core.ts";

/**
 * Integration options come from conductor.json, so they are decoded here
 * before a client is constructed. A missing token or channel is a config
 * error, not a runtime surprise inside a request.
 */

const integrationBase = { baseUrl: z.string().optional() };

const linearOptionsSchema = z.object({ ...integrationBase, token: z.string(), teamId: z.string().optional() });
const sentryOptionsSchema = z.object({
  ...integrationBase,
  token: z.string(),
  org: z.string(),
  project: z.string(),
});
const slackOptionsSchema = z.object({
  ...integrationBase,
  token: z.string(),
  channel: z.string(),
  taskCreation: z.boolean().optional(),
});
const notionOptionsSchema = z.object({
  ...integrationBase,
  token: z.string(),
  databaseId: z.string(),
  writeEnabled: z.boolean().optional(),
});
const githubOptionsSchema = z.object({ ...integrationBase, token: z.string(), owner: z.string(), repo: z.string() });

function decode<T>(id: string, schema: z.ZodType<T>, options: Record<string, unknown>): T {
  const parsed = schema.safeParse(options);
  if (!parsed.success) {
    throw new ConductorError("invalid_input", `${id} integration options are invalid`, parsed.error.issues);
  }
  return parsed.data;
}

export function decodeLinearOptions(options: Record<string, unknown>): LinearOptions {
  return decode("linear", linearOptionsSchema, options);
}

export function decodeSentryOptions(options: Record<string, unknown>): SentryOptions {
  return decode("sentry", sentryOptionsSchema, options);
}

export function decodeSlackOptions(options: Record<string, unknown>): SlackOptions {
  return decode("slack", slackOptionsSchema, options);
}

export function decodeNotionOptions(options: Record<string, unknown>): NotionOptions {
  return decode("notion", notionOptionsSchema, options);
}

export function decodeGitHubOptions(options: Record<string, unknown>): GitHubOptions {
  return decode("github", githubOptionsSchema, options);
}
