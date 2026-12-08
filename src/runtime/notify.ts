import { recordOf } from "#src/runtime/payloads.ts";
import type { McpToolClient } from "#src/runtime/runtime.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface ApprovalMessage {
  title: string;
  body: string;
  approvalId: string;
  url?: string | undefined;
}

export interface Notifier {
  id: string;
  send(message: ApprovalMessage): Promise<void>;
}

/** Writes one JSON line per approval. Useful as a log or a pipe. */
export class CliNotifier implements Notifier {
  readonly id = "cli";
  private write: (line: string) => void;

  constructor(write: (line: string) => void = (line) => process.stderr.write(line)) {
    this.write = write;
  }

  send(message: ApprovalMessage): Promise<void> {
    this.write(`${JSON.stringify({ type: "approval", ...message })}\n`);
    return Promise.resolve();
  }
}

/** POSTs the approval to a URL (a Slack workflow, a relay, anything that accepts JSON). */
export class HttpNotifier implements Notifier {
  readonly id = "http";
  private url: string;
  private token?: string;
  private fetchImpl: typeof fetch;

  constructor(options: { url: string; token?: string | undefined; fetch?: typeof fetch | undefined }) {
    this.url = options.url;
    if (options.token !== undefined) this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
  }

  async send(message: ApprovalMessage): Promise<void> {
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify(message),
    });
    if (!response.ok) {
      throw new ConductorError("internal", `approval notification failed: ${response.status}`, undefined, true);
    }
  }
}

/** Sends the approval into a T3 thread through the documented MCP tool. */
export class T3Notifier implements Notifier {
  readonly id = "t3";
  private client: McpToolClient;
  private threadId: string;

  constructor(client: McpToolClient, threadId: string) {
    this.client = client;
    this.threadId = threadId;
  }

  async send(message: ApprovalMessage): Promise<void> {
    const lines = [`Approval needed: ${message.title}`, "", message.body, "", `Approval id: ${message.approvalId}`];
    if (message.url) lines.push(message.url);
    await this.client.callTool("t3_thread_send", {
      threadId: this.threadId,
      message: lines.join("\n"),
      mode: "queue",
    });
  }
}

/** Posts Block Kit approve/deny buttons. The button value is the approval id. */
export class SlackApprovalNotifier implements Notifier {
  readonly id = "slack";
  private token: string;
  private channel: string;
  private url: string;
  private fetchImpl: typeof fetch;

  constructor(options: { token: string; channel: string; url?: string | undefined; fetch?: typeof fetch | undefined }) {
    this.token = options.token;
    this.channel = options.channel;
    this.url = options.url ?? "https://slack.com/api/chat.postMessage";
    this.fetchImpl = options.fetch ?? fetch;
  }

  async send(message: ApprovalMessage): Promise<void> {
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: this.channel,
        text: `Approval needed: ${message.title}`,
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: `*Approval needed:* ${message.title}\n${message.body}` },
          },
          {
            type: "actions",
            block_id: `approval:${message.approvalId}`,
            elements: [
              {
                type: "button",
                action_id: "conductor_approve",
                text: { type: "plain_text", text: "Approve" },
                style: "primary",
                value: message.approvalId,
              },
              {
                type: "button",
                action_id: "conductor_deny",
                text: { type: "plain_text", text: "Deny" },
                style: "danger",
                value: message.approvalId,
              },
            ],
          },
        ],
      }),
    });
    if (!response.ok) {
      throw new ConductorError("internal", `slack notification failed: ${response.status}`, undefined, true);
    }
    const body = recordOf(await response.json().catch(() => ({})));
    if (body["ok"] === false) {
      const detail = typeof body["error"] === "string" ? body["error"] : "unknown";
      throw new ConductorError("internal", `slack error: ${detail}`, undefined, true);
    }
  }
}

export class NullNotifier implements Notifier {
  readonly id = "null";
  async send(): Promise<void> {}
}

export function createNotifiers(
  config: {
    channels: string[];
    httpUrl?: string | undefined;
    httpToken?: string | undefined;
    t3ThreadId?: string | undefined;
    slackToken?: string | undefined;
    slackChannel?: string | undefined;
  },
  deps: {
    mcpClient?: McpToolClient | undefined;
    write?: ((line: string) => void) | undefined;
    fetch?: typeof fetch | undefined;
  } = {},
): Notifier[] {
  const notifiers: Notifier[] = [];
  for (const channel of config.channels) {
    if (channel === "cli") notifiers.push(new CliNotifier(deps.write));
    else if (channel === "http" && config.httpUrl) {
      notifiers.push(new HttpNotifier({ url: config.httpUrl, token: config.httpToken }));
    } else if (channel === "t3" && deps.mcpClient && config.t3ThreadId) {
      notifiers.push(new T3Notifier(deps.mcpClient, config.t3ThreadId));
    } else if (channel === "slack" && config.slackToken && config.slackChannel) {
      notifiers.push(
        new SlackApprovalNotifier({
          token: config.slackToken,
          channel: config.slackChannel,
          fetch: deps.fetch,
        }),
      );
    }
  }
  return notifiers;
}
