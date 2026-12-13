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

export interface TodoItem {
  readonly text: string;
  readonly state: "open" | "active" | "done" | "dropped";
}

/** What an agent does while it answers. Texts are always whole: the answer, or the thinking, so far. */
export type AgentUpdate =
  | { readonly kind: "text"; readonly text: string }
  /** The model's own thinking, when its service sends it in readable form. */
  | { readonly kind: "thought"; readonly text: string }
  | {
      readonly kind: "action";
      readonly id: string;
      /** The agent's own name for the tool. */
      readonly tool: string;
      readonly text: string;
      readonly state: "active" | "done" | "failed";
    }
  | { readonly kind: "todo"; readonly items: readonly TodoItem[] };

export interface LiveQuestion {
  readonly text: string;
  readonly files: readonly string[];
}

/** An agent that stays open for a conversation. */
export interface LiveAgent {
  isOpen(): boolean;
  /** One question at a time. The result is the whole last message. */
  ask(question: LiveQuestion, onUpdate: (update: AgentUpdate) => void): Promise<string>;
  /** Ends the running answer; the conversation stays. */
  stop(): void;
  close(): void;
}

/** What a live agent may reach besides the project, which it may always read. */
export interface LiveAgentAccess {
  readonly writePaths: readonly string[];
  readonly readPaths: readonly string[];
  /** Below a write path, but not to be changed: projects, which only orders change. */
  readonly keptPaths: readonly string[];
  /** The owner's folders, where files that hold keys stay closed. */
  readonly closeKeysIn?: readonly string[];
  /** Conductor's toolbox, where the agent uses the owner's connected services without seeing a key. */
  readonly toolTarget?: { readonly url: string; readonly token: string };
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
  /** Optional: an agent that stays open and answers as it writes. */
  /** `onLater` is told what comes after an answer ended: a helper reports back, and the agent speaks again. */
  openLiveAgent?: ((access: LiveAgentAccess, onLater: (update: AgentUpdate) => void) => LiveAgent) | undefined;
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
