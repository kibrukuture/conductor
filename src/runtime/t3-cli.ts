import { decodeT3Thread, decodeT3ThreadList, type T3ThreadPayload } from "#src/runtime/payloads.ts";
import { isMissingThreadText, threadStatus } from "#src/runtime/runtime/t3-contract.ts";
import type {
  PermissionDecision,
  PromptOptions,
  RunHandle,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  TrackedRun,
  WorkspaceRef,
} from "#src/runtime/runtime.ts";
import { RuntimeUnavailableError, runtimeFailureKindOf } from "#src/runtime/runtime-failure.ts";
import { bunCliRunner, type CliRunner, type PendingTurn, type T3CliOptions } from "#src/runtime/t3-cli-types.ts";

export type { CliResult, CliRunner, T3CliOptions } from "#src/runtime/t3-cli-types.ts";

import { ConductorError } from "#src/shared/core.ts";

/**
 * T3 Code runtime over the documented `t3 thread` host scripting CLI.
 *
 * This is the local transport: it drives the running T3 server on this machine
 * without OAuth. The MCP adapter (T3CodeAdapter) remains the remote path.
 */
export interface TurnSummary {
  readonly summary: string;
  readonly summaryChars: number;
}

/**
 * The full assistant text, never sliced: the planner parses this exact string.
 * Telemetry keeps summaryChars and bounds its own display instead.
 */
export function turnSummary(text: string | undefined): TurnSummary {
  const summary = text && text.length > 0 ? text : "turn completed";
  return { summary, summaryChars: summary.length };
}

function isUnknownProject(error: unknown): boolean {
  return error instanceof ConductorError && /no T3 Code project matches/i.test(JSON.stringify(error.details ?? ""));
}

/** The start of the agent's last message, for an error line. */
function lastReply(thread: T3ThreadPayload): string {
  const last = [...(thread.messages ?? [])].reverse().find((message) => message.role === "assistant");
  return (last?.text ?? "").slice(0, 300);
}

export class T3CliAdapter implements RuntimeAdapter {
  readonly id = "t3code";
  private projectPath: string;
  private bin: string;
  private baseDir?: string;
  private provider?: string;
  private model?: string;
  private runner: CliRunner;
  private now: () => number;
  private pending = new Map<string, PendingTurn>();
  private activitySeen = new Map<string, { runId?: string | undefined; at: number }>();
  private counter = 0;

  constructor(options: T3CliOptions) {
    this.projectPath = options.projectPath;
    this.bin = options.bin ?? "t3";
    if (options.baseDir !== undefined) this.baseDir = options.baseDir;
    if (options.provider !== undefined) this.provider = options.provider;
    if (options.model !== undefined) this.model = options.model;
    this.runner = options.runner ?? bunCliRunner;
    this.now = options.now ?? (() => Date.now());
  }

  private async run(args: string[]): Promise<unknown> {
    const full = [this.bin, ...args, "--json", "--log-level", "none"];
    if (this.baseDir) full.push("--base-dir", this.baseDir);
    const spawn = await this.runner(full);
    if (spawn.exitCode !== 0) {
      const detail = `${spawn.stderr}\n${spawn.stdout}`;
      const isMissing = isMissingThreadText(detail);
      throw new RuntimeUnavailableError(`t3 ${args.join(" ")} failed with exit ${spawn.exitCode}`, isMissing, {
        stderr: spawn.stderr.slice(-2000),
        stdout: spawn.stdout.slice(-2000),
      });
    }
    const text = spawn.stdout.trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new RuntimeUnavailableError(`t3 ${args.join(" ")} returned non-JSON output`, false, {
        stdout: text.slice(-2000),
      });
    }
  }

  private threadOf(body: unknown): T3ThreadPayload {
    if (typeof body === "object" && body !== null && "thread" in body) {
      const nested = body.thread;
      const messages = "messages" in body ? body.messages : undefined;
      const threadBody =
        typeof nested === "object" && nested !== null
          ? { ...nested, ...(Array.isArray(messages) ? { messages } : {}) }
          : { messages };
      return decodeT3Thread(threadBody) ?? {};
    }
    return decodeT3Thread(body) ?? {};
  }

  async listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    let body: unknown;
    try {
      body = await this.run(["thread", "list", "--project", this.projectPath]);
    } catch (error) {
      // T3 answered: it is up, and a project it does not know has no threads yet.
      if (isUnknownProject(error)) return [];
      throw error;
    }
    const threads = decodeT3ThreadList(body) ?? [];
    return threads.map((thread) => this.toSession(thread, workspace.id));
  }

  private toSession(thread: T3ThreadPayload, workspaceId: string): RuntimeSession {
    const id = thread.threadId ?? thread.id;
    if (!id) throw new ConductorError("internal", "T3 thread payload has no id");
    return {
      id,
      runtime: this.id,
      workspaceId,
      title: thread.title,
      status: threadStatus(thread.status),
      raw: thread,
    };
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const body = await this.run(["thread", "show", id]);
    return this.toSession(this.threadOf(body), "");
  }

  /**
   * Last real activity from the thread's `updatedAt`, with the observed run id
   * as a fallback for payloads that omit it. Null means the thread is genuinely
   * unreadable, so the caller must not treat silence as a stall.
   */
  async activity(sessionId: string): Promise<number | null> {
    try {
      const body = await this.run(["thread", "show", sessionId]);
      const thread = this.threadOf(body);
      const parsed = thread.updatedAt ? Date.parse(thread.updatedAt) : Number.NaN;
      const runId = thread.latestRunId ?? thread.activeRunId ?? undefined;
      if (Number.isFinite(parsed)) {
        this.activitySeen.set(sessionId, { runId, at: parsed });
        return parsed;
      }
      const seen = this.activitySeen.get(sessionId);
      if (!seen || seen.runId !== runId) {
        const at = this.now();
        this.activitySeen.set(sessionId, { runId, at });
        return at;
      }
      return seen.at;
    } catch {
      return null;
    }
  }

  /** T3 starts threads only in projects it knows, so a new folder is added first. */
  private async startThread(args: string[]): Promise<unknown> {
    try {
      return await this.run(args);
    } catch (error) {
      if (!isUnknownProject(error)) throw error;
      const addArgs = [this.bin, "project", "add", this.projectPath, "--log-level", "none"];
      if (this.baseDir) addArgs.push("--base-dir", this.baseDir);
      const addRun = await this.runner(addArgs);
      if (addRun.exitCode !== 0) {
        throw new RuntimeUnavailableError(`t3 could not add the project ${this.projectPath}`, false, {
          stderr: addRun.stderr.slice(-2000),
        });
      }
      return await this.run(args);
    }
  }

  async createSession(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession> {
    const message = seed?.message ?? "Reply with exactly: ready";
    const args = ["thread", "start", this.projectPath, message];
    if (this.provider) args.push("--provider", this.provider);
    if (this.model) args.push("--model", this.model);
    if (seed?.title) args.push("--title", seed.title);
    const body = await this.startThread(args);
    const thread = this.threadOf(body);
    const id = thread.threadId ?? thread.id;
    if (!id) throw new ConductorError("internal", "T3 did not return a thread id", { body });
    return { id, runtime: this.id, workspaceId: workspace.id, status: "busy", raw: thread };
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    // T3 thread ids can carry a prefix (for example "mcp:"), so any non-empty
    // session id is treated as an existing thread. An empty id starts one.
    const isExisting = sessionId.trim().length > 0;
    let baselineRunId: string | undefined;
    if (isExisting) {
      const before = this.threadOf(await this.run(["thread", "show", sessionId]));
      baselineRunId = before.latestRunId ?? undefined;
    }
    const startArgs = ["thread", "start", this.projectPath, prompt];
    if (this.provider) startArgs.push("--provider", this.provider);
    if (this.model) startArgs.push("--model", this.model);
    const body = isExisting ? await this.run(["thread", "send", sessionId, prompt]) : await this.startThread(startArgs);
    const threadId = this.threadOf(body).threadId ?? (isExisting ? sessionId : undefined);
    if (!threadId) {
      throw new ConductorError("internal", "T3 did not return a thread id", { body });
    }
    this.pending.set(threadId, { idempotencyKey: options.idempotencyKey, asked: false, baselineRunId });
    return {
      runtimeRunId: threadId,
      sessionId: threadId,
      idempotencyKey: options.idempotencyKey,
      startedAt: this.now(),
    };
  }

  async interrupt(_sessionId: string): Promise<void> {
    await Promise.resolve();
    throw new ConductorError("policy_denied", "T3 Code has no documented interrupt command for host scripts");
  }

  async replyPermission(_sessionId: string, _requestId: string, _decision: PermissionDecision): Promise<void> {
    await Promise.resolve();
    throw new ConductorError(
      "policy_denied",
      "T3 questions are answered by sending a message to the thread, which the approval broker does not do yet",
    );
  }

  async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    // Polling transport: use poll().
  }

  async poll(trackedRuns: TrackedRun[] = []): Promise<RuntimeEvent[]> {
    const events: RuntimeEvent[] = [];
    // A restarted process has no in-memory pending map. Rebuild it from the runs
    // still active in the database so their threads keep being watched.
    const trackedThreads = new Set<string>();
    for (const run of trackedRuns) {
      if (!run.sessionId) continue;
      trackedThreads.add(run.sessionId);
      if (!this.pending.has(run.sessionId)) {
        this.pending.set(run.sessionId, { idempotencyKey: `tracked:${run.runId}`, asked: false });
      }
    }
    for (const [threadId, pending] of [...this.pending]) {
      let thread: T3ThreadPayload;
      try {
        const body = await this.run(["thread", "show", threadId, "--messages", "1"]);
        thread = this.threadOf(body);
      } catch (error) {
        // Only a thread that is gone ends its run. One that cannot be read now
        // is most likely still working: ending the run would throw that work
        // away and start it again, so it is read again on the next poll.
        const kind = runtimeFailureKindOf(error);
        if (kind === "thread_missing" && trackedThreads.has(threadId)) {
          events.push({
            source: this.id,
            sourceEventId: `${threadId}:unavailable:${++this.counter}`,
            type: "run_failed",
            payload: {
              sessionId: threadId,
              idempotencyKey: pending.idempotencyKey,
              runtimeSessionId: threadId,
              error: `thread unavailable: ${error instanceof Error ? error.message : String(error)}`,
              // The runtime failed, not the work: the engine hands the attempt back.
              runtimeFailure: kind,
            },
            receivedAt: this.now(),
          });
          this.pending.delete(threadId);
        }
        continue;
      }
      const status = thread.status;
      const runId = thread.latestRunId ?? thread.activeRunId ?? undefined;
      const base = {
        sessionId: threadId,
        idempotencyKey: pending.idempotencyKey,
        runtimeSessionId: threadId,
      };
      // Ignore the state the thread was already in before our prompt.
      if (runId !== undefined && runId === pending.baselineRunId) continue;
      // A tracked run whose thread is idle has no terminal event to read: the
      // turn ended while this process was not watching. Fail it so it retries.
      if (status === "idle" && trackedThreads.has(threadId)) {
        events.push({
          source: this.id,
          sourceEventId: `${threadId}:idle:${thread.updatedAt ?? ++this.counter}`,
          type: "run_failed",
          payload: { ...base, error: "thread idle without a terminal run", runtimeFailure: "turn_broken" },
          receivedAt: this.now(),
        });
        this.pending.delete(threadId);
        continue;
      }
      if (status === "completed") {
        const body = await this.run(["thread", "show", threadId, "--messages", "1"]).catch(() => null);
        const messages = this.threadOf(body).messages ?? [];
        const last = [...messages].reverse().find((m) => m.role === "assistant");
        events.push({
          source: this.id,
          sourceEventId: `${threadId}:completed:${thread.updatedAt ?? ++this.counter}`,
          type: "turn_completed",
          payload: { ...base, ...turnSummary(last?.text) },
          receivedAt: this.now(),
        });
        this.pending.delete(threadId);
      } else if (status === "interrupted" || status === "cancelled") {
        events.push({
          source: this.id,
          sourceEventId: `${threadId}:${status}:${thread.updatedAt ?? ++this.counter}`,
          type: "run_interrupted",
          payload: { ...base, reason: `thread ${status}` },
          receivedAt: this.now(),
        });
        this.pending.delete(threadId);
      } else if (status === "failed") {
        events.push({
          source: this.id,
          sourceEventId: `${threadId}:${status}:${thread.updatedAt ?? ++this.counter}`,
          type: "run_failed",
          // T3 marks a turn failed when the provider broke off, not when the
          // agent did poor work; the provider's reason is its last message.
          payload: {
            ...base,
            error: `thread ${status}${lastReply(thread) ? `: ${lastReply(thread)}` : ""}`,
            runtimeFailure: "turn_broken",
          },
          receivedAt: this.now(),
        });
        this.pending.delete(threadId);
      } else if ((thread.pendingRequestCount ?? 0) > 0 && !pending.asked) {
        pending.asked = true;
        events.push({
          source: this.id,
          sourceEventId: `${threadId}:question:${thread.pendingRequestCount}:${thread.updatedAt ?? ++this.counter}`,
          type: "question_asked",
          payload: { ...base, question: "T3 thread is waiting for an answer" },
          receivedAt: this.now(),
        });
      }
    }
    return events;
  }

  capabilities(): RuntimeCapabilities {
    return { approvals: true, questions: true, mcp: true, worktrees: true, streaming: false };
  }
}
