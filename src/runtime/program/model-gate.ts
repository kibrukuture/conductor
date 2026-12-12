import type { OpenCodeProvider } from "#src/shared/config-types.ts";
import { ConductorError } from "#src/shared/core.ts";

/** OpenCode's paid plan with many models. Its key is the owner's, so no agent may see it. */
export const GO_PROVIDER_ID = "opencode-go";
export const GO_URL = "https://opencode.ai/inference/go";
const CLIENT_NAME = "conductor/1.0";
const KEY_NAME = { service: "conductor", name: "opencode-go" };
const KEY_HINT = "OpenCode Go needs your key once: close the chat and run `conduct key`";

/** Where an agent finds its model, and the word that lets it in there. */
export interface ModelTarget {
  readonly baseUrl: string;
  readonly apiKey: string;
}

export interface ModelGateOptions {
  readonly targetUrl: string;
  readonly readKey: () => Promise<string | null>;
}

/**
 * A door on this machine to a model service that needs a key. The agent is
 * given the door and a word made up for this run; the key is added behind it.
 * Only questions to a model pass, and only to the one service.
 */
export function openModelGate({ targetUrl, readKey }: ModelGateOptions): {
  readonly targetFor: (sessionId: string) => ModelTarget;
  readonly close: () => void;
} {
  const token = crypto.randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // A model may think for minutes without a word.
    idleTimeout: 0,
    async fetch(request) {
      const sessionId = /^\/([\w-]+)\/chat\/completions$/.exec(new URL(request.url).pathname)?.[1];
      if (!sessionId || request.method !== "POST") return refusal(404, "only questions to a model pass here");
      if (request.headers.get("authorization") !== `Bearer ${token}`) return refusal(401, "unknown caller");
      const key = await readKey();
      if (!key) return refusal(400, KEY_HINT);
      const reply = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: request.headers.get("accept") ?? "application/json",
          authorization: `Bearer ${key}`,
          "user-agent": CLIENT_NAME,
          "x-opencode-session": sessionId,
        },
        body: await request.text(),
        // The key goes to this one address and is never sent on to another.
        redirect: "manual",
        signal: request.signal,
        timeout: false,
      });
      const type = reply.headers.get("content-type") ?? "application/json";
      return new Response(reply.body, { status: reply.status, headers: { "content-type": type } });
    },
  });
  server.unref();
  return {
    targetFor: (sessionId) => ({ baseUrl: `http://127.0.0.1:${server.port}/${sessionId}`, apiKey: token }),
    close: () => void server.stop(true),
  };
}

function refusal(status: number, message: string): Response {
  return Response.json({ error: { message } }, { status });
}

/** Finds the way to each service, and opens the door to OpenCode Go when it is first needed. */
export class ModelHost {
  private goGate: ReturnType<typeof openModelGate> | null = null;

  targetFor(provider: OpenCodeProvider, sessionId: string): ModelTarget {
    // Every other service is reached through a proxy of the owner's that holds its key.
    if (provider.id !== GO_PROVIDER_ID) return { baseUrl: provider.baseUrl, apiKey: "held-by-the-local-proxy" };
    this.goGate ??= openModelGate({ targetUrl: `${GO_URL}/openai/v1/chat/completions`, readKey: readGoKey });
    return this.goGate.targetFor(sessionId);
  }

  close(): void {
    this.goGate?.close();
    this.goGate = null;
  }
}

/** The key lives in the keychain of this computer, which the agents' sandbox closes. */
function readGoKey(): Promise<string | null> {
  return Bun.secrets.get(KEY_NAME);
}

export async function hasGoKey(): Promise<boolean> {
  return (await readGoKey()) !== null;
}

/** Keeps the key only when the service takes it. */
export async function keepGoKey(key: string): Promise<void> {
  const reply = await fetch(`${GO_URL}/v1/usage`, {
    headers: { authorization: `Bearer ${key}`, "user-agent": CLIENT_NAME },
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
  if (reply.status === 401) throw new ConductorError("invalid_input", "OpenCode does not know this key");
  if (reply.status === 403) throw new ConductorError("invalid_input", "this key has no OpenCode Go plan");
  if (!reply.ok) throw new ConductorError("internal", `OpenCode answered ${reply.status}; try again later`);
  await Bun.secrets.set({ ...KEY_NAME, value: key });
}

export async function dropGoKey(): Promise<boolean> {
  return Bun.secrets.delete(KEY_NAME);
}
