import { resolve, sep } from "node:path";
import type {
  ModelTarget,
  PermissionDecision,
  PromptOptions,
  RunHandle,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  TrackedRun,
  WorkspaceManifest,
  WorkspaceRef,
} from "#src/runtime/runtime/types.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface McpToolClient {
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface T3CodeOptions {
  projectId?: string;
  now?: () => number;
  /** Passed to t3_thread_launch when Conductor creates a thread. */
  runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  workspaceStrategy?: { type: "root" | "existing_worktree" | "worktree"; branch?: string; baseRef?: string };
  modelSelection?: { provider?: string; instanceId?: string; model: string; options?: Record<string, unknown> };
  /** How a prompt reaches an existing thread. `queue` never steers a running turn. */
  sendMode?: "auto" | "queue" | "steer" | "restart";
}

interface T3Thread {
  id?: string;
  threadId?: string;
  title?: string;
  status?: string;
  projectId?: string;
  worktreePath?: string | null;
  pendingRequestCount?: number;
  updatedAt?: string;
  latestRunId?: string;
  activeRunId?: string | null;
}

function threadId(thread: T3Thread): string {
  const id = thread.id ?? thread.threadId;
  if (!id) throw new ConductorError("internal", "T3 thread payload has no id");
  return id;
}

function firstLine(text: string): string {
  const line = text
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find((l) => l.length > 0);
  return (line ?? "Conductor step").slice(0, 80);
}

function threadStatus(status: string | undefined): RuntimeSession["status"] {
  if (status === "running" || status === "starting" || status === "preparing" || status === "queued") return "busy";
  if (status === "idle" || status === "completed" || status === "waiting") return "idle";
  return "unknown";
}

interface PendingThreadTurn {
  idempotencyKey: string;
  asked: boolean;
  /** The thread's latest run before this prompt, so a stale "completed" is never mistaken for ours. */
  baselineRunId?: string;
  /** Consecutive unreadable polls. A deleted thread must not hang the plan. */
  failures?: number;
  /** Polls where the turn looked complete but its reply was not readable yet. */
  misses?: number;
}

const TERMINAL_RUN = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);

/**
 * T3 Code over its MCP endpoint. Uses only documented tools:
 * t3_thread_list, t3_thread_read, t3_thread_launch, t3_thread_send,
 * t3_thread_wait, t3_thread_interrupt and t3_pending_request.
 */
export class T3CodeAdapter implements RuntimeAdapter {
  readonly id = "t3code";
  private client: McpToolClient;
  private projectId?: string;
  private now: () => number;
  private pending = new Map<string, PendingThreadTurn>();
  private counter = 0;
  private launchOptions: Pick<T3CodeOptions, "runtimeMode" | "workspaceStrategy" | "modelSelection" | "sendMode">;

  constructor(client: McpToolClient, options: T3CodeOptions = {}) {
    this.client = client;
    this.projectId = options.projectId;
    this.now = options.now ?? (() => Date.now());
    this.launchOptions = {
      runtimeMode: options.runtimeMode,
      workspaceStrategy: options.workspaceStrategy,
      modelSelection: options.modelSelection,
      sendMode: options.sendMode,
    };
  }

  private toSession(thread: T3Thread, workspaceId: string): RuntimeSession {
    return {
      id: threadId(thread),
      runtime: "t3code",
      workspaceId,
      title: thread.title,
      status: threadStatus(thread.status),
      raw: thread,
    };
  }

  async listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    const reply = (await this.client.callTool("t3_thread_list", {
      ...(this.projectId ? { projectId: this.projectId } : { allProjects: true }),
    })) as { threads?: T3Thread[] } | T3Thread[];
    const threads = Array.isArray(reply) ? reply : (reply?.threads ?? []);
    return threads.map((thread) => this.toSession(thread, workspace.id));
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const reply = (await this.client.callTool("t3_thread_read", { threadId: id, limit: 1, runLimit: 1 })) as
      | { thread?: T3Thread }
      | T3Thread;
    const thread = "thread" in reply && reply.thread ? reply.thread : (reply as T3Thread);
    return this.toSession({ ...thread, threadId: id }, "");
  }

  /** Last real activity from the MCP thread payload. Null when unreadable. */
  async activity(sessionId: string): Promise<number | null> {
    try {
      const thread = (await this.getSession(sessionId)).raw as T3Thread | undefined;
      const parsed = thread?.updatedAt ? Date.parse(thread.updatedAt) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    const existing = sessionId.trim().length > 0;
    // Record the pre-send run id. Completion is only accepted for a different run.
    let baselineRunId: string | undefined;
    if (existing) {
      const before = (await this.client.callTool("t3_thread_read", { threadId: sessionId, limit: 1, runLimit: 1 })) as {
        thread?: T3Thread;
      };
      baselineRunId = before?.thread?.latestRunId;
      // Never stack a prompt on a running turn unless queuing was asked for.
      if (
        threadStatus(before?.thread?.status) === "busy" &&
        this.launchOptions.sendMode !== "queue" &&
        options.mode !== "queue"
      ) {
        throw new ConductorError(
          "conflict",
          "thread is busy; wait for the current turn to finish",
          { busy: true },
          true,
        );
      }
      // A retried run must not send its prompt twice. The marker at the end of
      // the prompt is the proof that this exact run was already delivered.
      const marker = `<!-- conductor:run:${options.idempotencyKey} -->`;
      const history = (await this.client.callTool("t3_thread_read", {
        threadId: sessionId,
        view: "messages",
        limit: 20,
        runLimit: 1,
        maxCharsPerItem: 20_000,
      })) as { items?: { type?: string; text?: string; runId?: string }[] };
      const delivered = (history?.items ?? []).find(
        (item) => item.type === "user_message" && typeof item.text === "string" && item.text.includes(marker),
      );
      if (delivered) {
        return {
          runtimeRunId: delivered.runId ?? options.idempotencyKey,
          sessionId,
          idempotencyKey: options.idempotencyKey,
          startedAt: this.now(),
          deduplicated: true,
        };
      }
    }
    const reply = existing
      ? ((await this.client.callTool("t3_thread_send", {
          threadId: sessionId,
          message: prompt,
          mode: options.mode ?? this.launchOptions.sendMode ?? "auto",
          clientRequestId: options.idempotencyKey,
        })) as { threadId?: string; runId?: string })
      : ((await this.client.callTool("t3_thread_launch", {
          ...(this.projectId ? { projectId: this.projectId } : { scratch: true }),
          title: (options.metadata?.title as string | undefined) ?? firstLine(prompt),
          message: prompt,
          clientRequestId: options.idempotencyKey,
          ...(this.launchOptions.runtimeMode ? { runtimeMode: this.launchOptions.runtimeMode } : {}),
          ...(this.launchOptions.workspaceStrategy ? { workspaceStrategy: this.launchOptions.workspaceStrategy } : {}),
          ...(this.launchOptions.modelSelection ? { modelSelection: this.launchOptions.modelSelection } : {}),
        })) as { threadId?: string; runId?: string });
    const resolvedThread = reply?.threadId ?? sessionId;
    if (!resolvedThread) throw new ConductorError("internal", "T3 returned no thread id");
    this.pending.set(resolvedThread, { idempotencyKey: options.idempotencyKey, asked: false, baselineRunId });
    return {
      runtimeRunId: reply?.runId ?? resolvedThread,
      sessionId: resolvedThread,
      idempotencyKey: options.idempotencyKey,
      startedAt: this.now(),
    };
  }

  async interrupt(sessionId: string, reason?: string): Promise<void> {
    await this.client.callTool("t3_thread_interrupt", {
      threadId: sessionId,
      ...(reason ? { reason } : {}),
    });
  }

  async replyPermission(
    sessionId: string,
    requestId: string,
    decision: PermissionDecision,
    answers: Record<string, unknown> = {},
  ): Promise<void> {
    if (decision === "reject") {
      throw new ConductorError(
        "policy_denied",
        "T3 pending requests cannot be denied through MCP; deny it in the T3 Code app",
      );
    }
    await this.client.callTool("t3_pending_request", {
      action: "respond",
      threadId: sessionId,
      requestId,
      answers,
    });
  }

  async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    // Poll-only: T3 events are read with poll() through t3_thread_read.
  }

  /** The last assistant reply for a run, so turn events carry real text. */
  private async lastAssistantText(threadId: string, runId?: string): Promise<string | undefined> {
    try {
      const body = (await this.client.callTool("t3_thread_read", {
        threadId,
        view: "messages",
        limit: 10,
        runLimit: 1,
        // The default per-item cap truncates long replies, losing the closing fence.
        maxCharsPerItem: 20_000,
      })) as { items?: { type?: string; text?: string; runId?: string; status?: string }[] };
      const entries = body?.items ?? [];
      const assistant = [...entries].reverse().find(
        (item) =>
          item.type === "assistant_message" &&
          typeof item.text === "string" &&
          // A streaming item is incomplete: its closing fence may not exist yet.
          (item.status === undefined || item.status === "completed") &&
          (!runId || item.runId === runId),
      );
      return assistant?.text?.slice(0, 8000);
    } catch {
      return undefined;
    }
  }

  async poll(tracked?: TrackedRun[]): Promise<RuntimeEvent[]> {
    const events: RuntimeEvent[] = [];
    // Process memory plus the database: a restarted process still watches
    // runs that another process dispatched.
    const work = new Map<string, PendingThreadTurn & { tracked?: boolean }>(this.pending);
    for (const entry of tracked ?? []) {
      if (!work.has(entry.sessionId)) {
        work.set(entry.sessionId, { idempotencyKey: entry.runId, asked: false, tracked: true });
      }
    }
    for (const [id, pending] of [...work]) {
      let body: { thread?: T3Thread; recentRuns?: { runId?: string; status?: string }[] };
      try {
        body = (await this.client.callTool("t3_thread_read", { threadId: id, limit: 1, runLimit: 1 })) as typeof body;
        pending.failures = 0;
      } catch (error) {
        pending.failures = (pending.failures ?? 0) + 1;
        if (pending.failures >= 3) {
          events.push({
            source: this.id,
            sourceEventId: `${id}:unreadable:${++this.counter}`,
            type: "run_failed",
            payload: {
              sessionId: id,
              runtimeSessionId: id,
              idempotencyKey: pending.idempotencyKey,
              error: `thread is unreadable: ${String(error)}`,
              retryable: true,
            },
            receivedAt: this.now(),
          });
          this.pending.delete(id);
        }
        continue;
      }
      const thread = body?.thread;
      if (!thread) continue;
      const status = thread.status;
      const run = body.recentRuns?.[0];
      const runId = run?.runId ?? thread.latestRunId;
      const base = { sessionId: id, runtimeSessionId: id, idempotencyKey: pending.idempotencyKey };
      const dedupe = `${id}:${status}:${runId ?? thread.updatedAt ?? ++this.counter}`;
      // Ignore the state the thread was already in when we sent the prompt.
      // A tracked run has no baseline: it is already running in the database.
      if (!pending.tracked && runId === pending.baselineRunId) continue;
      if (status === "completed" && (!run || TERMINAL_RUN.has(run.status ?? ""))) {
        // T3 can report a run complete a moment before its reply is readable.
        // Wait a few polls rather than emitting a summary with no content.
        let summary = await this.lastAssistantText(id, run?.runId);
        if (!summary) {
          pending.misses = (pending.misses ?? 0) + 1;
          if (pending.misses < 3) continue;
          summary = await this.lastAssistantText(id, undefined);
        }
        events.push({
          source: this.id,
          sourceEventId: dedupe,
          type: "turn_completed",
          payload: { ...base, summary: summary ?? "thread completed" },
          receivedAt: this.now(),
        });
        this.pending.delete(id);
      } else if (
        status === "failed" ||
        status === "interrupted" ||
        status === "cancelled" ||
        run?.status === "failed"
      ) {
        events.push({
          source: this.id,
          sourceEventId: dedupe,
          type: "run_failed",
          payload: { ...base, error: `thread ${status}` },
          receivedAt: this.now(),
        });
        this.pending.delete(id);
      } else if ((thread.pendingRequestCount ?? 0) > 0 && !pending.asked) {
        pending.asked = true;
        events.push({
          source: this.id,
          sourceEventId: `${id}:question:${thread.pendingRequestCount}:${++this.counter}`,
          type: "question_asked",
          payload: { ...base, question: "T3 thread is waiting for an answer" },
          receivedAt: this.now(),
        });
      }
    }
    return events;
  }

  async dispatch(manifest: WorkspaceManifest, sessionId: string): Promise<{ rootPath: string; sessionId?: string }> {
    const session = await this.getSession(sessionId);
    const worktree = (session.raw as { worktreePath?: string | null } | undefined)?.worktreePath;
    if (!worktree) throw new ConductorError("policy_denied", "the thread has no workspace");
    const base = resolve(worktree);
    const root = resolve(manifest.rootPath);
    if (root !== base && !root.startsWith(base + sep)) {
      throw new ConductorError("policy_denied", `manifest root ${root} is outside the thread workspace ${base}`);
    }
    return { rootPath: base, sessionId };
  }

  async compact(sessionId: string): Promise<void> {
    // T3 owns the provider-specific /compact command.
    await this.client.callTool("t3_thread_send", { threadId: sessionId, message: "/compact", mode: "queue" });
  }

  async switchModel(sessionId: string, spec: ModelTarget): Promise<void> {
    // T3 changes an existing thread's model through t3_thread_configure.
    await this.client.callTool("t3_thread_configure", {
      threadId: sessionId,
      modelSelection: {
        ...(spec.provider ? { provider: spec.provider } : {}),
        ...(spec.instanceId ? { instanceId: spec.instanceId } : {}),
        model: spec.model,
        ...(spec.variant ? { options: { variant: spec.variant } } : {}),
      },
    });
  }

  async createSession(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession> {
    const reply = (await this.client.callTool("t3_thread_launch", {
      ...(this.projectId ? { projectId: this.projectId } : { scratch: true }),
      title: seed?.title ?? "Conductor reattach",
      message: seed?.message ?? "Continue the plan.",
      clientRequestId: `rematerialize-${crypto.randomUUID()}`,
      ...(this.launchOptions.runtimeMode ? { runtimeMode: this.launchOptions.runtimeMode } : {}),
      ...(this.launchOptions.modelSelection ? { modelSelection: this.launchOptions.modelSelection } : {}),
    })) as { threadId?: string };
    if (!reply?.threadId) throw new ConductorError("internal", "T3 did not return a thread id");
    return { id: reply.threadId, runtime: this.id, workspaceId: workspace.id, status: "busy", raw: reply };
  }

  capabilities(): RuntimeCapabilities {
    return {
      approvals: true,
      questions: true,
      mcp: true,
      worktrees: true,
      streaming: false,
      nativeCompaction: true,
    };
  }
}

// ------------------------------------------------------------- generic-http
