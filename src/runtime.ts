import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { ConductorError } from "./shared/core";

export interface WorkspaceRef {
  id: string;
  rootPath: string;
}

export interface RuntimeSession {
  id: string;
  runtime: string;
  workspaceId: string;
  title?: string;
  status: "idle" | "busy" | "unknown";
  raw?: unknown;
}

export interface RunHandle {
  runtimeRunId: string;
  sessionId: string;
  idempotencyKey: string;
  startedAt: number;
  /** The prompt was already in the thread, so nothing was sent again. */
  deduplicated?: boolean;
}

export interface PromptOptions {
  idempotencyKey: string;
  timeoutMs?: number;
  metadata?: Record<string, unknown>;
  /** How to reach a busy thread: wait (default), queue a new turn, steer, restart. */
  mode?: "auto" | "queue" | "steer" | "restart";
}

export interface RuntimeEvent {
  source: string;
  sourceEventId: string;
  type: string;
  payload: Record<string, unknown>;
  receivedAt: number;
}

export interface RuntimeCapabilities {
  approvals: boolean;
  questions: boolean;
  mcp: boolean;
  worktrees: boolean;
  streaming: boolean;
  /** The runtime compacts natively instead of via a generic command. */
  nativeCompaction?: boolean;
}

export type PermissionDecision = "once" | "always" | "reject";

export interface RuntimeAdapter {
  readonly id: string;
  listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]>;
  getSession(id: string): Promise<RuntimeSession>;
  sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle>;
  interrupt(sessionId: string): Promise<void>;
  replyPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void>;
  subscribeEvents(cursor?: string): AsyncIterable<RuntimeEvent>;
  capabilities(): RuntimeCapabilities;
  /**
   * Optional pull interface for runtimes that poll instead of stream.
   * `tracked` comes from the database, so a restarted process still watches
   * turns it did not send itself.
   */
  poll?(tracked?: TrackedRun[]): Promise<RuntimeEvent[]>;
  /**
   * Optional: open a new runtime session in a workspace. Used only to replace a
   * session that no longer exists, never to replace a live one.
   */
  createSession?(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession>;
  /** Optional: switch the model (and variant) of an existing session. Not every runtime allows it. */
  switchModel?(sessionId: string, spec: ModelTarget): Promise<void>;
  /** Optional: how full the session's context is, for pre-compaction handoffs. */
  contextUsage?(sessionId: string): Promise<{ tokens: number; limit?: number } | null>;
  /** Optional: epoch ms of the session's last real activity, to detect hung turns. */
  activity?(sessionId: string): Promise<number | null>;
  /** Optional: ask the runtime to compact its own conversation. */
  compact?(sessionId: string): Promise<void>;
  /** Optional: resolve a manifest to the workspace this adapter will use. */
  dispatch?(
    manifest: WorkspaceManifest,
    sessionId: string,
  ): Promise<{ rootPath: string; sessionId?: string; baseUrl?: string }>;
}

/**
 * What a step needs from its workspace. It is a description, not a promise
 * about how any adapter provides it.
 */
export interface WorkspaceManifest {
  rootPath: string;
  files?: string[];
  env?: Record<string, string>;
  mounts?: { source: string; target: string }[];
}

/**
 * Validates the manifest against an allowed base, creates the directories and
 * returns the resolved manifest. Anything that escapes the base is refused.
 */
export function materializeManifest(manifest: WorkspaceManifest, baseDir: string): WorkspaceManifest {
  // Compare real paths even when the target does not exist yet: /var is a
  // symlink to /private/var on macOS, and a naive resolve() would mismatch.
  const realOf = (path: string): string => {
    let current = resolve(path);
    const tail: string[] = [];
    while (!existsSync(current)) {
      const parent = dirname(current);
      if (parent === current) break;
      tail.unshift(current.slice(parent.length).replace(/^\//, ""));
      current = parent;
    }
    return [existsSync(current) ? realpathSync(current) : current, ...tail].join(sep);
  };
  const base = realOf(baseDir);
  const inside = (candidate: string): string => {
    const real = realOf(resolve(base, candidate));
    if (real !== base && !real.startsWith(base + sep)) {
      throw new ConductorError("policy_denied", `path escapes the workspace base: ${candidate}`);
    }
    return real;
  };
  const root = inside(manifest.rootPath);
  mkdirSync(root, { recursive: true });
  for (const file of manifest.files ?? []) {
    const path = inside(resolve(root, file));
    mkdirSync(dirname(path), { recursive: true });
  }
  for (const mount of manifest.mounts ?? []) {
    inside(resolve(root, mount.target));
  }
  return { ...manifest, rootPath: root };
}

/** A run that is active in the database, so polling does not depend on process memory. */
export interface TrackedRun {
  sessionId: string;
  runId: string;
  runtimeRunId?: string;
}

/** A model plus its granular settings. */
export interface ModelTarget {
  model: string;
  provider?: string;
  instanceId?: string;
  variant?: string;
}

// ------------------------------------------------------------------- fake

export type FakeTurn =
  | { outcome: "ok"; payload?: Record<string, unknown> }
  | { outcome: "fail"; payload?: Record<string, unknown> }
  | { outcome: "question"; payload?: Record<string, unknown> }
  | { outcome: "permission"; payload?: Record<string, unknown> };

export interface FakeRuntimeOptions {
  id?: string;
  onPrompt?: (sessionId: string, prompt: string, turn: number) => void;
  now?: () => number;
}

/** Deterministic runtime for tests and the demo. */
export class FakeRuntime implements RuntimeAdapter {
  readonly id: string;
  private sessions = new Map<string, RuntimeSession>();
  private scripts = new Map<string, FakeTurn[]>();
  private events: RuntimeEvent[] = [];
  private turns = new Map<string, number>();
  private counter = 0;
  private onPrompt?: FakeRuntimeOptions["onPrompt"];
  private now: () => number;

  constructor(options: FakeRuntimeOptions = {}) {
    this.id = options.id ?? "opencode";
    this.onPrompt = options.onPrompt;
    this.now = options.now ?? (() => Date.now());
  }

  addSession(id: string, workspaceId: string, title?: string): RuntimeSession {
    const session: RuntimeSession = { id, runtime: this.id, workspaceId, title, status: "idle" };
    this.sessions.set(id, session);
    return session;
  }

  removeSession(id: string): void {
    this.sessions.delete(id);
  }

  readonly modelSwitches: { sessionId: string; model: string; variant?: string }[] = [];
  private contextUsageMap = new Map<string, { tokens: number; limit?: number }>();

  setContextUsage(id: string, usage: { tokens: number; limit?: number } | null): void {
    if (usage) this.contextUsageMap.set(id, usage);
    else this.contextUsageMap.delete(id);
  }

  private lastActivity = new Map<string, number>();

  setLastActivity(id: string, at: number | null): void {
    if (at === null) this.lastActivity.delete(id);
    else this.lastActivity.set(id, at);
  }

  async activity(id: string): Promise<number | null> {
    return this.lastActivity.get(id) ?? this.now();
  }

  readonly compacts: string[] = [];

  async compact(id: string): Promise<void> {
    this.compacts.push(id);
  }

  async contextUsage(id: string): Promise<{ tokens: number; limit?: number } | null> {
    return this.contextUsageMap.get(id) ?? null;
  }

  readonly manifests: WorkspaceManifest[] = [];

  async dispatch(manifest: WorkspaceManifest, sessionId: string): Promise<{ rootPath: string; sessionId?: string }> {
    this.manifests.push(manifest);
    return { rootPath: manifest.rootPath, sessionId };
  }

  async switchModel(sessionId: string, spec: ModelTarget): Promise<void> {
    this.modelSwitches.push({ sessionId, model: spec.model, variant: spec.variant });
  }

  async createSession(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession> {
    const id = `fake-session-${++this.counter}`;
    return this.addSession(id, workspace.id, seed?.title);
  }

  scriptSession(id: string, turns: FakeTurn[]): void {
    this.scripts.set(id, [...turns]);
  }

  setSessionStatus(id: string, status: RuntimeSession["status"]): void {
    const session = this.sessions.get(id);
    if (session) session.status = status;
  }

  async listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    return [...this.sessions.values()].filter((s) => s.workspaceId === workspace.id);
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const session = this.sessions.get(id);
    if (!session) throw new ConductorError("not_found", `runtime session ${id}`);
    return session;
  }

  async sendPrompt(sessionId: string, _prompt: string, options: PromptOptions): Promise<RunHandle> {
    if (!this.sessions.has(sessionId)) throw new ConductorError("not_found", `runtime session ${sessionId}`);
    const turn = (this.turns.get(sessionId) ?? 0) + 1;
    this.turns.set(sessionId, turn);
    this.onPrompt?.(sessionId, _prompt, turn);
    const script = this.scripts.get(sessionId)?.shift() ?? { outcome: "ok" as const };
    const runtimeRunId = `fake-run-${++this.counter}`;
    const type =
      script.outcome === "ok"
        ? "turn_completed"
        : script.outcome === "question"
          ? "question_asked"
          : script.outcome === "permission"
            ? "permission_requested"
            : "run_failed";
    this.events.push({
      source: this.id,
      sourceEventId: `${runtimeRunId}-${type}`,
      type,
      payload: {
        sessionId,
        runtimeRunId,
        idempotencyKey: options.idempotencyKey,
        turn,
        ...(script.payload ?? {}),
      },
      receivedAt: this.now(),
    });
    return { runtimeRunId, sessionId, idempotencyKey: options.idempotencyKey, startedAt: this.now() };
  }

  readonly interrupts: string[] = [];

  async interrupt(sessionId: string): Promise<void> {
    this.interrupts.push(sessionId);
    this.events.push({
      source: this.id,
      sourceEventId: `interrupt-${sessionId}-${++this.counter}`,
      type: "run_failed",
      payload: { sessionId, interrupted: true },
      receivedAt: this.now(),
    });
  }

  async replyPermission(_sessionId: string, _requestId: string, _decision: PermissionDecision): Promise<void> {}

  async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    while (this.events.length > 0) yield this.events.shift()!;
  }

  async poll(_tracked?: TrackedRun[]): Promise<RuntimeEvent[]> {
    return this.events.splice(0, this.events.length);
  }

  nativeCompaction = false;

  capabilities(): RuntimeCapabilities {
    return {
      approvals: true,
      questions: true,
      mcp: true,
      worktrees: true,
      streaming: false,
      nativeCompaction: this.nativeCompaction,
    };
  }
}

// ---------------------------------------------------------------- opencode

export interface OpenCodeOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  now?: () => number;
}

interface OpenCodeSessionPayload {
  id?: string;
  sessionID?: string;
  title?: string;
  status?: string;
  directory?: string;
}

function normalizeOpenCodeSession(raw: OpenCodeSessionPayload, workspaceId: string): RuntimeSession {
  const id = raw.id ?? raw.sessionID;
  if (!id) throw new ConductorError("internal", "OpenCode session payload has no id");
  const status = raw.status === "active" || raw.status === "busy" ? "busy" : raw.status === "idle" ? "idle" : "unknown";
  return { id, runtime: "opencode", workspaceId, title: raw.title, status, raw };
}

export class OpenCodeAdapter implements RuntimeAdapter {
  readonly id = "opencode";
  private baseUrl: string;
  private token: string;
  private fetchImpl: typeof fetch;
  private now: () => number;

  constructor(options: OpenCodeOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  private headers(): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, "content-type": "application/json" };
  }

  private async call(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) },
    });
    if (!response.ok) {
      throw new ConductorError(
        "internal",
        `OpenCode ${init.method ?? "GET"} ${path} failed: ${response.status}`,
        {
          status: response.status,
        },
        response.status >= 500 || response.status === 429,
      );
    }
    return response;
  }

  async listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    const response = await this.call("/api/session");
    const body = (await response.json()) as OpenCodeSessionPayload[] | { data?: OpenCodeSessionPayload[] };
    const list = Array.isArray(body) ? body : (body.data ?? []);
    return list.map((raw) => normalizeOpenCodeSession(raw, workspace.id));
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const response = await this.call(`/api/session/${encodeURIComponent(id)}`);
    return normalizeOpenCodeSession((await response.json()) as OpenCodeSessionPayload, "");
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    const response = await this.call(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: prompt, idempotencyKey: options.idempotencyKey, ...(options.metadata ?? {}) }),
    });
    const body = (await response.json().catch(() => ({}))) as { id?: string; messageID?: string };
    return {
      runtimeRunId: body.id ?? body.messageID ?? options.idempotencyKey,
      sessionId,
      idempotencyKey: options.idempotencyKey,
      startedAt: this.now(),
    };
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.call(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, { method: "POST" });
  }

  async replyPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void> {
    await this.call(`/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`, {
      method: "POST",
      body: JSON.stringify({ decision }),
    });
  }

  async *subscribeEvents(cursor?: string): AsyncIterable<RuntimeEvent> {
    const response = await this.call(`/api/event${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (!data) continue;
            const parsed = JSON.parse(data) as Record<string, unknown>;
            yield {
              source: "opencode",
              sourceEventId: String(parsed.id ?? parsed.eventID ?? `${this.now()}-${Math.random()}`),
              type: String(parsed.type ?? "unknown"),
              payload: parsed,
              receivedAt: this.now(),
            };
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  async switchModel(sessionId: string, spec: ModelTarget): Promise<void> {
    // OpenCode selects variants with the #variant suffix on the model reference.
    const model = spec.variant ? `${spec.model}#${spec.variant}` : spec.model;
    await this.call(`/api/session/${encodeURIComponent(sessionId)}/model`, {
      method: "POST",
      body: JSON.stringify({ model }),
    });
  }

  async compact(sessionId: string): Promise<void> {
    // OpenCode has a documented compact route.
    await this.call(`/api/session/${encodeURIComponent(sessionId)}/compact`, { method: "POST" });
  }

  async activity(sessionId: string): Promise<number | null> {
    const thread = (await this.getSession(sessionId)).raw as { updatedAt?: string } | undefined;
    const parsed = thread?.updatedAt ? Date.parse(thread.updatedAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : null;
  }

  async contextUsage(sessionId: string): Promise<{ tokens: number; limit?: number } | null> {
    const response = await this.call(`/api/session/${encodeURIComponent(sessionId)}/context`);
    const body = (await response.json().catch(() => ({}))) as Record<string, any>;
    // Best effort: the context payload shape is not part of the stable contract.
    const tokens = Number(body.tokens ?? body.usedTokens ?? body.usage?.tokens ?? body.context?.tokens ?? 0);
    const limit = Number(body.limit ?? body.contextLimit ?? body.usage?.limit ?? body.context?.limit ?? 0);
    if (!tokens) return null;
    return { tokens, ...(limit > 0 ? { limit } : {}) };
  }

  async createSession(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession> {
    const response = await this.call("/api/session", {
      method: "POST",
      body: JSON.stringify({ title: seed?.title, directory: workspace.rootPath }),
    });
    const body = (await response.json()) as OpenCodeSessionPayload;
    const session = normalizeOpenCodeSession(body, workspace.id);
    if (seed?.message) {
      await this.sendPrompt(session.id, seed.message, { idempotencyKey: `rematerialize-${session.id}` });
      session.status = "busy";
    }
    return session;
  }

  capabilities(): RuntimeCapabilities {
    return { approvals: true, questions: true, mcp: true, worktrees: true, streaming: true };
  }
}

// ------------------------------------------------------------------- t3code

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
    const result = (await this.client.callTool("t3_thread_list", {
      ...(this.projectId ? { projectId: this.projectId } : { allProjects: true }),
    })) as { threads?: T3Thread[] } | T3Thread[];
    const threads = Array.isArray(result) ? result : (result?.threads ?? []);
    return threads.map((thread) => this.toSession(thread, workspace.id));
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const result = (await this.client.callTool("t3_thread_read", { threadId: id, limit: 1, runLimit: 1 })) as
      | { thread?: T3Thread }
      | T3Thread;
    const thread = "thread" in result && result.thread ? result.thread : (result as T3Thread);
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
    const result = existing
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
    const resolvedThread = result?.threadId ?? sessionId;
    if (!resolvedThread) throw new ConductorError("internal", "T3 returned no thread id");
    this.pending.set(resolvedThread, { idempotencyKey: options.idempotencyKey, asked: false, baselineRunId });
    return {
      runtimeRunId: result?.runId ?? resolvedThread,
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
      const items = body?.items ?? [];
      const assistant = [...items].reverse().find(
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
    const info = await this.getSession(sessionId);
    const worktree = (info.raw as { worktreePath?: string | null } | undefined)?.worktreePath;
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
    const result = (await this.client.callTool("t3_thread_launch", {
      ...(this.projectId ? { projectId: this.projectId } : { scratch: true }),
      title: seed?.title ?? "Conductor reattach",
      message: seed?.message ?? "Continue the plan.",
      clientRequestId: `rematerialize-${crypto.randomUUID()}`,
      ...(this.launchOptions.runtimeMode ? { runtimeMode: this.launchOptions.runtimeMode } : {}),
      ...(this.launchOptions.modelSelection ? { modelSelection: this.launchOptions.modelSelection } : {}),
    })) as { threadId?: string };
    if (!result?.threadId) throw new ConductorError("internal", "T3 did not return a thread id");
    return { id: result.threadId, runtime: this.id, workspaceId: workspace.id, status: "busy", raw: result };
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

export interface GenericHttpOptions {
  baseUrl: string;
  token?: string;
  fetch?: typeof fetch;
}

/** Stub adapter for future runtimes. Implements the documented JSON contract only. */
export class GenericHttpAdapter implements RuntimeAdapter {
  readonly id = "generic-http";
  private baseUrl: string;
  private token?: string;
  private fetchImpl: typeof fetch;

  constructor(options: GenericHttpOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetch ?? fetch;
  }

  private headers(): Record<string, string> {
    return { "content-type": "application/json", ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) };
  }

  async listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    const response = await this.fetchImpl(`${this.baseUrl}/sessions`, { headers: this.headers() });
    if (!response.ok) throw new ConductorError("internal", `generic runtime list failed: ${response.status}`);
    const body = (await response.json()) as RuntimeSession[];
    return body.map((s) => ({ ...s, workspaceId: workspace.id, runtime: this.id }));
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const response = await this.fetchImpl(`${this.baseUrl}/sessions/${encodeURIComponent(id)}`, {
      headers: this.headers(),
    });
    if (!response.ok) throw new ConductorError("not_found", `generic session ${id}`);
    return (await response.json()) as RuntimeSession;
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    const response = await this.fetchImpl(`${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ prompt, idempotencyKey: options.idempotencyKey }),
    });
    if (!response.ok) throw new ConductorError("internal", `generic prompt failed: ${response.status}`);
    const body = (await response.json()) as { id?: string };
    return {
      runtimeRunId: body.id ?? options.idempotencyKey,
      sessionId,
      idempotencyKey: options.idempotencyKey,
      startedAt: Date.now(),
    };
  }

  async dispatch(
    manifest: WorkspaceManifest,
    sessionId: string,
  ): Promise<{ rootPath: string; sessionId?: string; baseUrl?: string }> {
    return { rootPath: manifest.rootPath, sessionId, baseUrl: this.baseUrl };
  }

  async interrupt(sessionId: string): Promise<void> {
    await this.fetchImpl(`${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/interrupt`, {
      method: "POST",
      headers: this.headers(),
    });
  }

  async replyPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void> {
    await this.fetchImpl(
      `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}`,
      { method: "POST", headers: this.headers(), body: JSON.stringify({ decision }) },
    );
  }

  async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    // Contract: GET /events returns newline-delimited JSON events.
    const response = await this.fetchImpl(`${this.baseUrl}/events`, { headers: this.headers() });
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line) yield JSON.parse(line) as RuntimeEvent;
          index = buffer.indexOf("\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  capabilities(): RuntimeCapabilities {
    return { approvals: true, questions: false, mcp: false, worktrees: false, streaming: true };
  }
}
