import type { Integration } from "#src/runtime/integrations/support.ts";
export type {
  GitHubOptions,
  IntegrationContext,
  LinearOptions,
  NotionOptions,
  SentryOptions,
  SlackOptions,
} from "#src/runtime/integration-types.ts";
export * from "#src/runtime/integrations/support.ts";
export { LinearIntegration } from "#src/runtime/integrations/linear.ts";
export { SentryIntegration } from "#src/runtime/integrations/sentry.ts";
export { SlackIntegration } from "#src/runtime/integrations/slack.ts";
export { NotionIntegration } from "#src/runtime/integrations/notion.ts";
export { GitHubIntegration } from "#src/runtime/integrations/github.ts";

import { GitHubIntegration } from "#src/runtime/integrations/github.ts";
import { LinearIntegration } from "#src/runtime/integrations/linear.ts";
import { NotionIntegration } from "#src/runtime/integrations/notion.ts";
import { SentryIntegration } from "#src/runtime/integrations/sentry.ts";
import { SlackIntegration } from "#src/runtime/integrations/slack.ts";
import { ConductorError } from "#src/shared/core.ts";
import {
  decodeGitHubOptions,
  decodeLinearOptions,
  decodeNotionOptions,
  decodeSentryOptions,
  decodeSlackOptions,
} from "#src/runtime/integration-options.ts";

export function createIntegration(id: string, options: Record<string, unknown>): Integration {
  switch (id) {
    case "linear":
      return new LinearIntegration(decodeLinearOptions(options));
    case "sentry":
      return new SentryIntegration(decodeSentryOptions(options));
    case "slack":
      return new SlackIntegration(decodeSlackOptions(options));
    case "notion":
      return new NotionIntegration(decodeNotionOptions(options));
    case "github":
      return new GitHubIntegration(decodeGitHubOptions(options));
    default:
      throw new ConductorError("invalid_input", `unknown integration: ${id}`);
  }
}
