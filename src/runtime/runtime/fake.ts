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

  deleteSession(id: string): void {
    this.sessions.delete(id);
  }

  readonly modelSwitches: { sessionId: string; model: string; variant?: string | undefined }[] = [];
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

  activity(id: string): Promise<number | null> {
    return Promise.resolve(this.lastActivity.get(id) ?? this.now());
  }

  readonly compacts: string[] = [];

  compact(id: string): Promise<void> {
    this.compacts.push(id);
    return Promise.resolve();
  }

  contextUsage(id: string): Promise<{ tokens: number; limit?: number } | null> {
    return Promise.resolve(this.contextUsageMap.get(id) ?? null);
  }

  readonly manifests: WorkspaceManifest[] = [];

  dispatch(manifest: WorkspaceManifest, sessionId: string): Promise<{ rootPath: string; sessionId?: string }> {
    this.manifests.push(manifest);
    return Promise.resolve({ rootPath: manifest.rootPath, sessionId });
  }

  switchModel(sessionId: string, spec: ModelTarget): Promise<void> {
    this.modelSwitches.push({ sessionId, model: spec.model, variant: spec.variant });
    return Promise.resolve();
  }

  createSession(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession> {
    const id = `fake-session-${++this.counter}`;
    return Promise.resolve(this.addSession(id, workspace.id, seed?.title));
  }

  scriptSession(id: string, turns: FakeTurn[]): void {
    this.scripts.set(id, [...turns]);
  }

  setSessionStatus(id: string, status: RuntimeSession["status"]): void {
    const session = this.sessions.get(id);
    if (session) session.status = status;
  }

  listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    return Promise.resolve([...this.sessions.values()].filter((s) => s.workspaceId === workspace.id));
  }

  getSession(id: string): Promise<RuntimeSession> {
    const session = this.sessions.get(id);
    if (!session) throw new ConductorError("not_found", `runtime session ${id}`);
    return Promise.resolve(session);
  }

  sendPrompt(sessionId: string, _prompt: string, options: PromptOptions): Promise<RunHandle> {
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
    return Promise.resolve({
      runtimeRunId,
      sessionId,
      idempotencyKey: options.idempotencyKey,
      startedAt: this.now(),
    });
  }

  readonly interrupts: string[] = [];

  interrupt(sessionId: string): Promise<void> {
    this.interrupts.push(sessionId);
    this.events.push({
      source: this.id,
      sourceEventId: `interrupt-${sessionId}-${++this.counter}`,
      type: "run_failed",
      payload: { sessionId, interrupted: true },
      receivedAt: this.now(),
    });
    return Promise.resolve();
  }

  replyPermission(_sessionId: string, _requestId: string, _decision: PermissionDecision): Promise<void> {
    return Promise.resolve();
  }

  async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    await Promise.resolve();
    for (;;) {
      const event = this.events.shift();
      if (!event) break;
      yield event;
    }
  }

  poll(_tracked?: TrackedRun[]): Promise<RuntimeEvent[]> {
    return Promise.resolve(this.events.splice(0, this.events.length));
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
