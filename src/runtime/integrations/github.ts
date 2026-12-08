import type { GitHubOptions } from "#src/runtime/integration-types.ts";
import {
  type Health,
  type Integration,
  type NormalizedEvent,
  type ReportInput,
  recordList,
  requestJson,
  stringOrNull,
  withMarker,
  withRetry,
} from "#src/runtime/integrations/support.ts";
import { ConductorError, textOf } from "#src/shared/core.ts";

export class GitHubIntegration implements Integration {
  readonly id = "github";
  private fetchImpl: typeof fetch;
  private now: () => number;
  private baseUrl: string;
  private token: string;
  private owner: string;
  private repo: string;
  private cursor: string | null = null;

  constructor(options: GitHubOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.baseUrl = options.baseUrl ?? "https://api.github.com";
    this.token = options.token;
    this.owner = options.owner;
    this.repo = options.repo;
  }

  async fetchEvents(cursor: string | null): Promise<NormalizedEvent[]> {
    const since = cursor ?? this.cursor;
    const url = `${this.baseUrl}/repos/${this.owner}/${this.repo}/issues?state=all&per_page=50${
      since ? `&since=${encodeURIComponent(since)}` : ""
    }`;
    const body = recordList(
      await withRetry(() =>
        requestJson(this.fetchImpl, url, {
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json" },
        }),
      ),
    );
    return body.map((issue) => {
      const number = Number(issue["number"]);
      const updated = textOf(issue["updated_at"] ?? "");
      const isPr = !!issue["pull_request"];
      return {
        source: this.id,
        sourceEventId: `${isPr ? "pr" : "issue"}:${number}:${updated}`,
        type: "integration_task_created" as const,
        payload: {
          task: {
            source: this.id,
            sourceId: `${this.repo}#${number}`,
            title: `${isPr ? "PR" : "Issue"} #${number}: ${textOf(issue["title"])}`,
            body: stringOrNull(issue["body"]),
            url: stringOrNull(issue["html_url"]),
            priority: 0,
            dedupeKey: `github:${this.owner}/${this.repo}:${isPr ? "pr" : "issue"}:${number}:${updated}`,
          },
          raw: issue,
        },
        receivedAt: this.now(),
      };
    });
  }

  ack(cursor: string): Promise<void> {
    this.cursor = cursor;
    return Promise.resolve();
  }

  async report(input: ReportInput): Promise<void> {
    const number = Number((input.sourceId ?? "").split("#").pop());
    if (!Number.isInteger(number) || number <= 0) {
      throw new ConductorError("invalid_input", "github write-back needs a source issue number");
    }
    await withRetry(() =>
      requestJson(this.fetchImpl, `${this.baseUrl}/repos/${this.owner}/${this.repo}/issues/${number}/comments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/vnd.github+json",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          body: withMarker(
            `${input.title}\n\n${input.body}${input.url ? `\n\n${input.url}` : ""}`,
            input.idempotencyKey,
          ),
        }),
      }),
    );
  }

  async healthCheck(): Promise<Health> {
    try {
      await requestJson(this.fetchImpl, `${this.baseUrl}/repos/${this.owner}/${this.repo}`, {
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/vnd.github+json" },
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : textOf(error) };
    }
  }
}
