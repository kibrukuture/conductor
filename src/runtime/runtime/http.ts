import type {
  PermissionDecision,
  PromptOptions,
  RunHandle,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  WorkspaceManifest,
  WorkspaceRef,
} from "#src/runtime/runtime/types.ts";
import { ConductorError } from "#src/shared/core.ts";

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
