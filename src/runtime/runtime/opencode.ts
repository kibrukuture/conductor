import type {
  ModelTarget,
  PermissionDecision,
  PromptOptions,
  RunHandle,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  WorkspaceRef,
} from "#src/runtime/runtime/types.ts";
import { ConductorError } from "#src/shared/core.ts";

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

function normalizeOpenCodeSession(sessionPayload: OpenCodeSessionPayload, workspaceId: string): RuntimeSession {
  const id = sessionPayload.id ?? sessionPayload.sessionID;
  if (!id) throw new ConductorError("internal", "OpenCode session payload has no id");
  const status =
    sessionPayload.status === "active" || sessionPayload.status === "busy"
      ? "busy"
      : sessionPayload.status === "idle"
        ? "idle"
        : "unknown";
  return { id, runtime: "opencode", workspaceId, title: sessionPayload.title, status, raw: sessionPayload };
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
    const body = (await response.json()) as
      | OpenCodeSessionPayload[]
      | { data?: OpenCodeSessionPayload[]; eventChunk?: OpenCodeSessionPayload[] };
    const list = Array.isArray(body) ? body : (body.data ?? body.eventChunk ?? []);
    return list.map((sessionPayload) => normalizeOpenCodeSession(sessionPayload, workspace.id));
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
            const eventBody = line.slice(5).trim();
            if (!eventBody) continue;
            const parsed = JSON.parse(eventBody) as Record<string, unknown>;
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
