import { resolve, sep } from "node:path";

import {
  decodeT3Messages,
  decodeT3Poll,
  decodeT3Ref,
  decodeT3Thread,
  decodeT3ThreadReply,
  decodeT3ThreadReplyList,
} from "#src/runtime/payloads.ts";
import {
  firstLine,
  type McpToolClient,
  type PendingThreadTurn,
  type T3CodeOptions,
  type T3Thread,
  threadAwareClient,
  threadId,
  threadStatus,
} from "#src/runtime/runtime/t3-contract.ts";

import { pollT3 } from "#src/runtime/runtime/t3-poll.ts";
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

export type { McpToolClient, T3CodeOptions } from "#src/runtime/runtime/t3-contract.ts";

export class T3CodeAdapter implements RuntimeAdapter {
  readonly id = "t3code";
  private client: McpToolClient;
  private projectId?: string;
  private now: () => number;
  private pending = new Map<string, PendingThreadTurn>();
  private counter = 0;
  private launchOptions: Pick<T3CodeOptions, "runtimeMode" | "workspaceStrategy" | "modelSelection" | "sendMode">;

  constructor(client: McpToolClient, options: T3CodeOptions = {}) {
    this.client = threadAwareClient(client);
    if (options.projectId !== undefined) this.projectId = options.projectId;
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
    const reply = await this.client.callTool("t3_thread_list", {
      ...(this.projectId ? { projectId: this.projectId } : { allProjects: true }),
    });
    const threads = decodeT3ThreadReplyList(reply);
    return threads.map((thread) => this.toSession(thread, workspace.id));
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const reply = await this.client.callTool("t3_thread_read", { threadId: id, limit: 1, runLimit: 1 });
    const thread = decodeT3ThreadReply(reply) ?? {};
    return this.toSession({ ...thread, threadId: id }, "");
  }

  /** Last real activity from the MCP thread payload. Null when unreadable. */
  async activity(sessionId: string): Promise<number | null> {
    try {
      const thread = decodeT3Thread((await this.getSession(sessionId)).raw);
      const parsed = thread?.updatedAt ? Date.parse(thread.updatedAt) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    const isExisting = sessionId.trim().length > 0;
    // Record the pre-send run id. Completion is only accepted for a different run.
    let baselineRunId: string | undefined;
    if (isExisting) {
      const before = decodeT3Poll(
        await this.client.callTool("t3_thread_read", { threadId: sessionId, limit: 1, runLimit: 1 }),
      );
      baselineRunId = before.thread?.latestRunId;
      // Never stack a prompt on a running turn unless queuing was asked for.
      if (
        threadStatus(before.thread?.status) === "busy" &&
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
      const history = decodeT3Messages(
        await this.client.callTool("t3_thread_read", {
          threadId: sessionId,
          view: "messages",
          limit: 20,
          runLimit: 1,
          maxCharsPerItem: 20_000,
        }),
      );
      const delivered = history.find(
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
    const reply = isExisting
      ? decodeT3Ref(
          await this.client.callTool("t3_thread_send", {
            threadId: sessionId,
            message: prompt,
            mode: options.mode ?? this.launchOptions.sendMode ?? "auto",
            clientRequestId: options.idempotencyKey,
          }),
        )
      : decodeT3Ref(
          await this.client.callTool("t3_thread_launch", {
            ...(this.projectId ? { projectId: this.projectId } : { scratch: true }),
            title: typeof options.metadata?.["title"] === "string" ? options.metadata["title"] : firstLine(prompt),
            message: prompt,
            clientRequestId: options.idempotencyKey,
            ...(this.launchOptions.runtimeMode ? { runtimeMode: this.launchOptions.runtimeMode } : {}),
            ...(this.launchOptions.workspaceStrategy
              ? { workspaceStrategy: this.launchOptions.workspaceStrategy }
              : {}),
            ...(this.launchOptions.modelSelection ? { modelSelection: this.launchOptions.modelSelection } : {}),
          }),
        );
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
  async poll(trackedRuns?: TrackedRun[]): Promise<RuntimeEvent[]> {
    return pollT3(
      {
        id: this.id,
        client: this.client,
        pending: this.pending,
        now: this.now,
        nextCounter: () => ++this.counter,
      },
      trackedRuns,
    );
  }
  async dispatch(manifest: WorkspaceManifest, sessionId: string): Promise<{ rootPath: string; sessionId?: string }> {
    const session = await this.getSession(sessionId);
    const worktree = decodeT3Thread(session.raw)?.worktreePath;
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
    const reply = decodeT3Ref(
      await this.client.callTool("t3_thread_launch", {
        ...(this.projectId ? { projectId: this.projectId } : { scratch: true }),
        title: seed?.title ?? "Conductor reattach",
        message: seed?.message ?? "Continue the plan.",
        clientRequestId: `rematerialize-${crypto.randomUUID()}`,
        ...(this.launchOptions.runtimeMode ? { runtimeMode: this.launchOptions.runtimeMode } : {}),
        ...(this.launchOptions.modelSelection ? { modelSelection: this.launchOptions.modelSelection } : {}),
      }),
    );
    if (!reply.threadId) throw new ConductorError("internal", "T3 did not return a thread id");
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
