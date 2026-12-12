export interface WorkspaceRef {
  id: string;
  rootPath: string;
}

export interface RuntimeSession {
  id: string;
  runtime: string;
  workspaceId: string;
  title?: string | undefined;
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
  /** The only project folder the agent may change. Without one it may only read. */
  worktree?: string;
  /** Files handed over with the prompt: pictures and documents from the owner. */
  files?: readonly string[];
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

export interface AgentAction {
  readonly text: string;
  readonly at: number;
}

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
  poll?: ((trackedRuns?: TrackedRun[]) => Promise<RuntimeEvent[]>) | undefined;
  /**
   * Optional: open a new runtime session in a workspace. Used only to replace a
   * session that no longer exists, never to replace a live one.
   */
  createSession?:
    | ((workspace: WorkspaceRef, seed?: { title?: string; message?: string }) => Promise<RuntimeSession>)
    | undefined;
  /** Optional: switch the model (and variant) of an existing session. Not every runtime allows it. */
  switchModel?: ((sessionId: string, spec: ModelTarget) => Promise<void>) | undefined;
  /** Optional: how full the session's context is, for pre-compaction handoffs. */
  contextUsage?: ((sessionId: string) => Promise<{ tokens: number; limit?: number | undefined } | null>) | undefined;
  /** Optional: epoch ms of the session's last real activity, to detect hung turns. */
  activity?: ((sessionId: string) => Promise<number | null>) | undefined;
  /** Optional: the last thing the agent did in a session, in words the owner reads. */
  lastAction?: ((sessionId: string) => Promise<AgentAction | null>) | undefined;
  /** Optional: ask the runtime to compact its own conversation. */
  compact?: ((sessionId: string) => Promise<void>) | undefined;
  /** Optional: resolve a manifest to the workspace this adapter will use. */
  dispatch?:
    | ((
        manifest: WorkspaceManifest,
        sessionId: string,
      ) => Promise<{ rootPath: string; sessionId?: string | undefined; baseUrl?: string | undefined }>)
    | undefined;
}

/**
 * What a step needs from its workspace. It is a description, not a promise
 * about how any adapter provides it.
 */
export interface WorkspaceManifest {
  rootPath: string;
  files?: string[] | undefined;
  env?: Record<string, string> | undefined;
  mounts?: { source: string; target: string }[] | undefined;
}

/**
 * Validates the manifest against an allowed base, creates the directories and
 * returns the resolved manifest. Anything that escapes the base is refused.
 */

export interface TrackedRun {
  sessionId: string;
  runId: string;
  runtimeRunId?: string;
}

/** A model plus its granular settings. */
export interface ModelTarget {
  model: string;
  provider?: string | undefined;
  instanceId?: string | undefined;
  variant?: string | undefined;
}

// ------------------------------------------------------------------- fake
