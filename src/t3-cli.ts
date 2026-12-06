import { ConductorError } from "./core";
import type {
  PermissionDecision,
  PromptOptions,
  RunHandle,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  WorkspaceRef,
} from "./runtime";

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CliRunner = (args: string[]) => Promise<CliResult>;

export const bunCliRunner: CliRunner = async (args) => {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
};

export interface T3CliOptions {
  /** Path inside the T3 project. */
  projectPath: string;
  bin?: string;
  baseDir?: string;
  provider?: string;
  model?: string;
  runner?: CliRunner;
  now?: () => number;
}

interface T3ThreadPayload {
  threadId?: string;
  id?: string;
  title?: string;
  status?: string;
  pendingRequestCount?: number;
  updatedAt?: string;
  projectId?: string;
}

interface PendingTurn {
  idempotencyKey: string;
  asked: boolean;
  baselineRunId?: string;
}

const _TERMINAL_RUN = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);

interface T3ThreadShow extends T3ThreadPayload {
  latestRunId?: string;
  activeRunId?: string | null;
}

/**
 * T3 Code runtime over the documented `t3 thread` host scripting CLI.
 *
 * This is the local transport: it drives the running T3 server on this machine
 * without OAuth. The MCP adapter (T3CodeAdapter) remains the remote path.
 */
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
  private counter = 0;

  constructor(options: T3CliOptions) {
    this.projectPath = options.projectPath;
    this.bin = options.bin ?? "t3";
    this.baseDir = options.baseDir;
    this.provider = options.provider;
    this.model = options.model;
    this.runner = options.runner ?? bunCliRunner;
    this.now = options.now ?? (() => Date.now());
  }

  private async run(args: string[]): Promise<any> {
    const full = [this.bin, ...args, "--json", "--log-level", "none"];
    if (this.baseDir) full.push("--base-dir", this.baseDir);
    const result = await this.runner(full);
    if (result.exitCode !== 0) {
      throw new ConductorError(
        "internal",
        `t3 ${args.join(" ")} failed with exit ${result.exitCode}`,
        { stderr: result.stderr.slice(-2000), stdout: result.stdout.slice(-2000) },
        true,
      );
    }
    const text = result.stdout.trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new ConductorError("internal", `t3 ${args.join(" ")} returned non-JSON output`, {
        stdout: text.slice(-2000),
      });
    }
  }

  private threadOf(body: any): T3ThreadPayload {
    return (body?.thread ?? body ?? {}) as T3ThreadPayload;
  }

  async listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]> {
    const body = await this.run(["thread", "list"]);
    const threads: T3ThreadPayload[] = Array.isArray(body) ? body : (body?.threads ?? []);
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
      status: thread.status === "running" ? "busy" : thread.status === "completed" ? "idle" : "unknown",
      raw: thread,
    };
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const body = await this.run(["thread", "show", id]);
    return this.toSession(this.threadOf(body), "");
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    // T3 thread ids can carry a prefix (for example "mcp:"), so any non-empty
    // session id is treated as an existing thread. An empty id starts one.
    const existing = sessionId.trim().length > 0;
    let baselineRunId: string | undefined;
    if (existing) {
      const before = this.threadOf(await this.run(["thread", "show", sessionId])) as T3ThreadShow;
      baselineRunId = before.latestRunId ?? undefined;
    }
    const startArgs = ["thread", "start", this.projectPath, prompt];
    if (this.provider) startArgs.push("--provider", this.provider);
    if (this.model) startArgs.push("--model", this.model);
    const body = existing ? await this.run(["thread", "send", sessionId, prompt]) : await this.run(startArgs);
    const threadId = this.threadOf(body).threadId ?? (existing ? sessionId : undefined);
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
    throw new ConductorError("policy_denied", "T3 Code has no documented interrupt command for host scripts");
  }

  async replyPermission(_sessionId: string, _requestId: string, _decision: PermissionDecision): Promise<void> {
    throw new ConductorError(
      "policy_denied",
      "T3 questions are answered by sending a message to the thread, which the approval broker does not do yet",
    );
  }

  async *subscribeEvents(): AsyncIterable<RuntimeEvent> {
    // Polling transport: use poll().
  }

  async poll(): Promise<RuntimeEvent[]> {
    const events: RuntimeEvent[] = [];
    for (const [threadId, pending] of [...this.pending]) {
      let thread: T3ThreadPayload;
      try {
        const body = await this.run(["thread", "show", threadId, "--messages", "1"]);
        thread = this.threadOf(body);
      } catch {
        continue;
      }
      const status = thread.status;
      const runId = (thread as T3ThreadShow).latestRunId ?? (thread as T3ThreadShow).activeRunId ?? undefined;
      const base = {
        sessionId: threadId,
        idempotencyKey: pending.idempotencyKey,
        runtimeSessionId: threadId,
      };
      // Ignore the state the thread was already in before our prompt.
      if (runId !== undefined && runId === pending.baselineRunId) continue;
      if (status === "completed") {
        const body = await this.run(["thread", "show", threadId, "--messages", "1"]).catch(() => null);
        const messages = (body?.messages ?? []) as { role?: string; text?: string }[];
        const last = [...messages].reverse().find((m) => m.role === "assistant");
        events.push({
          source: this.id,
          sourceEventId: `${threadId}:completed:${thread.updatedAt ?? ++this.counter}`,
          type: "turn_completed",
          payload: { ...base, summary: last?.text?.slice(0, 2000) ?? "turn completed" },
          receivedAt: this.now(),
        });
        this.pending.delete(threadId);
      } else if (status === "failed" || status === "interrupted") {
        events.push({
          source: this.id,
          sourceEventId: `${threadId}:${status}:${thread.updatedAt ?? ++this.counter}`,
          type: "run_failed",
          payload: { ...base, error: `thread ${status}` },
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
