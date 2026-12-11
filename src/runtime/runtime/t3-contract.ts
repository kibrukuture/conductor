import type { T3ThreadPayload } from "#src/runtime/payloads.ts";
import type { RuntimeSession } from "#src/runtime/runtime/types.ts";

import { RuntimeUnavailableError } from "#src/runtime/runtime-failure.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface McpToolClient {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

/**
 * Whether T3's own words say a thread is gone. T3 has no error code for it, so
 * the words are matched, and they must be about a thread: an unknown tool or
 * project is another problem, and replacing the thread would not solve it.
 */
export function isMissingThreadText(text: string): boolean {
  return /\bthread\b.*(no longer available|not found|does not exist)|\b(unknown|no such) thread\b/i.test(text);
}

/** The client, with a gone thread reported as the typed error the engine replaces threads on. */
export function threadAwareClient(client: McpToolClient): McpToolClient {
  return {
    async callTool(name, args) {
      try {
        return await client.callTool(name, args);
      } catch (error) {
        if (typeof args["threadId"] !== "string" || !isMissingThreadText(String(error))) throw error;
        throw new RuntimeUnavailableError(`${name} failed: ${String(error)}`, true);
      }
    },
  };
}

export interface T3CodeOptions {
  projectId?: string | undefined;
  now?: (() => number) | undefined;
  /** Passed to t3_thread_launch when Conductor creates a thread. */
  runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access" | undefined;
  workspaceStrategy?:
    | { type: "root" | "existing_worktree" | "worktree"; branch?: string; baseRef?: string }
    | undefined;
  modelSelection?:
    | { provider?: string; instanceId?: string; model: string; options?: Record<string, unknown> }
    | undefined;
  /** How a prompt reaches an existing thread. `queue` never steers a running turn. */
  sendMode?: "auto" | "queue" | "steer" | "restart" | undefined;
}

export type T3Thread = T3ThreadPayload;

export function threadId(thread: T3Thread): string {
  const id = thread.id ?? thread.threadId;
  if (!id) throw new ConductorError("internal", "T3 thread payload has no id");
  return id;
}

export function firstLine(text: string): string {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find((l) => l.length > 0);
  return (line ?? "Conductor step").slice(0, 80);
}

export function threadStatus(status: string | undefined): RuntimeSession["status"] {
  if (status === "running" || status === "starting" || status === "preparing" || status === "queued") return "busy";
  if (status === "idle" || status === "completed" || status === "waiting") return "idle";
  // A turn that ended badly has ended: the thread takes the next message.
  if (status === "failed" || status === "interrupted" || status === "cancelled") return "idle";
  return "unknown";
}

export interface PendingThreadTurn {
  idempotencyKey: string;
  asked: boolean;
  /** The thread's latest run before this prompt, so a stale "completed" is never mistaken for ours. */
  baselineRunId?: string | undefined;
  /** Consecutive unreadable polls. A deleted thread must not hang the plan. */
  failures?: number | undefined;
  /** Polls where the turn looked complete but its reply was not readable yet. */
  misses?: number | undefined;
}

export const TERMINAL_RUN = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
