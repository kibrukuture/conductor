import {
  decodeOpenCodeRun,
  decodeOpenCodeSession,
  decodeOpenCodeSessionList,
  headersRecord,
  numberOf,
  recordOf,
} from "#src/runtime/payloads.ts";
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
import { ConductorError, textOf } from "#src/shared/core.ts";

export interface OpenCodeOptions {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  now?: () => number;
}

interface OpenCodeSessionPayload {
  id?: string | undefined;
  sessionID?: string | undefined;
  title?: string | undefined;
  status?: string | undefined;
  directory?: string | undefined;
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
      headers: { ...this.headers(), ...headersRecord(init.headers) },
    });
    if (!response.ok) {
      throw new ConductorError(
        // A session that is gone is replaced, not retried.
        response.status === 404 ? "not_found" : "internal",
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
    const list = decodeOpenCodeSessionList(await response.json());
    return list.map((sessionPayload) => normalizeOpenCodeSession(sessionPayload, workspace.id));
  }

  async getSession(id: string): Promise<RuntimeSession> {
    const response = await this.call(`/api/session/${encodeURIComponent(id)}`);
    const payload = decodeOpenCodeSession(await response.json());
    if (!payload) throw new ConductorError("internal", "OpenCode session payload is unreadable");
    return normalizeOpenCodeSession(payload, "");
  }

  async sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle> {
    const response = await this.call(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: prompt, idempotencyKey: options.idempotencyKey, ...(options.metadata ?? {}) }),
    });
    const body = decodeOpenCodeRun(await response.json().catch(() => ({})));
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
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const part of response.body) {
      if (!(part instanceof Uint8Array)) continue;
      buffer += decoder.decode(part, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const eventBody = line.slice(5).trim();
          if (!eventBody) continue;
          const raw: unknown = JSON.parse(eventBody);
          const parsed = recordOf(raw);
          yield {
            source: "opencode",
            sourceEventId: textOf(parsed["id"] ?? parsed["eventID"] ?? `${this.now()}-${Math.random()}`),
            type: textOf(parsed["type"] ?? "unknown"),
            payload: parsed,
            receivedAt: this.now(),
          };
        }
        boundary = buffer.indexOf("\n\n");
      }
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
    const thread = decodeOpenCodeSession((await this.getSession(sessionId)).raw);
    const parsed = thread?.updatedAt ? Date.parse(thread.updatedAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : null;
  }

  async contextUsage(sessionId: string): Promise<{ tokens: number; limit?: number } | null> {
    const response = await this.call(`/api/session/${encodeURIComponent(sessionId)}/context`);
    const body = recordOf(await response.json().catch(() => ({})));
    // Best effort: the context payload shape is not part of the stable contract.
    const usage = recordOf(body["usage"]);
    const context = recordOf(body["context"]);
    const tokens =
      numberOf(body["tokens"]) ??
      numberOf(body["usedTokens"]) ??
      numberOf(usage["tokens"]) ??
      numberOf(context["tokens"]) ??
      0;
    const limit =
      numberOf(body["limit"]) ??
      numberOf(body["contextLimit"]) ??
      numberOf(usage["limit"]) ??
      numberOf(context["limit"]) ??
      0;
    if (!tokens) return null;
    return { tokens, ...(limit > 0 ? { limit } : {}) };
  }

  async createSession(workspace: WorkspaceRef, seed?: { title?: string; message?: string }): Promise<RuntimeSession> {
    const response = await this.call("/api/session", {
      method: "POST",
      body: JSON.stringify({ title: seed?.title, directory: workspace.rootPath }),
    });
    const payload = decodeOpenCodeSession(await response.json());
    if (!payload) throw new ConductorError("internal", "OpenCode create returned no session");
    const session = normalizeOpenCodeSession(payload, workspace.id);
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
