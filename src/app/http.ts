import type { Server } from "bun";
import { handleApiRequest } from "#src/app/http-api.ts";
import { type HttpOptions, json } from "#src/app/http-support.ts";
import { handleWebhookRequest } from "#src/app/http-webhooks.ts";
import { serveStatusCard, statusBoard } from "#src/app/status-card-server.ts";
import { DEFAULT_DATABASE, type Registry } from "#src/engine/registry.ts";
import type { Conductor } from "#src/engine/service.ts";
import { constantTimeEquals } from "#src/runtime/webhooks.ts";

export type { HttpOptions } from "#src/app/http-support.ts";

export function createHttpHandler(
  conductor: Conductor,
  token: string,
  options: Pick<HttpOptions, "webhookSecrets" | "slackInteractive" | "maxBodyBytes" | "webhookFreshnessSeconds"> = {},
): (req: Request, server?: Server<unknown>) => Promise<Response | undefined> {
  return async (req: Request, server?: Server<unknown>): Promise<Response | undefined> => {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method;

    const webhook = await handleWebhookRequest(conductor, req, parts, method, options);
    if (webhook) return webhook;

    // The live status card is read-only and served on the same localhost daemon.
    const cardResponse = serveStatusCard(conductor, req, server);
    if (cardResponse !== undefined) return cardResponse;

    const auth = req.headers.get("authorization");
    // Constant-time comparison: a bearer token must not leak through timing.
    if (!auth || !constantTimeEquals(auth, `Bearer ${token}`)) {
      return json({ error: { code: "unauthorized", message: "missing or invalid bearer token" } }, 401);
    }
    return handleApiRequest(conductor, req, url, parts, method, token, options);
  };
}

const KNOWN_ROOTS = new Set([
  "health",
  "status",
  "sessions",
  "plans",
  "steps",
  "approvals",
  "budgets",
  "events",
  "tasks",
  "stop",
  "webhooks",
  "models",
  "campaigns",
]);

/**
 * Routes `/<database>/<path>` to a named Conductor and leaves the rest on the
 * default one. The bearer token is checked first, except for signed webhooks.
 */
export function createRegistryHttpHandler(
  registry: Registry,
  token: string,
  options: Pick<HttpOptions, "webhookSecrets" | "slackInteractive" | "maxBodyBytes" | "webhookFreshnessSeconds"> = {},
): (req: Request, server?: Server<unknown>) => Promise<Response | undefined> {
  const handlers = new Map<string, (req: Request, server?: Server<unknown>) => Promise<Response | undefined>>();
  const handlerFor = (name: string) => {
    let serveRequest = handlers.get(name);
    if (!serveRequest) {
      serveRequest = createHttpHandler(registry.get(name), token, options);
      handlers.set(name, serveRequest);
    }
    return serveRequest;
  };
  return async (req: Request, server?: Server<unknown>): Promise<Response | undefined> => {
    const url = new URL(req.url);
    const segments = url.pathname.split("/").filter(Boolean);
    const first = segments[0];
    const cardResponse = serveStatusCard(registry.get(DEFAULT_DATABASE), req, server);
    if (cardResponse !== undefined) return cardResponse;
    const isWebhook = first === "webhooks";
    if (!isWebhook) {
      const auth = req.headers.get("authorization");
      if (!auth || !constantTimeEquals(auth, `Bearer ${token}`)) {
        return json({ error: { code: "unauthorized", message: "missing or invalid bearer token" } }, 401);
      }
    }
    if (first && registry.has(first)) {
      const target = new URL(`/${segments.slice(1).join("/")}${url.search}`, url.origin).toString();
      const init: RequestInit & { duplex?: "half" } = {
        method: req.method,
        headers: req.headers,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: req.body, duplex: "half" }),
      };
      const rewritten = new Request(target, init);
      return handlerFor(first)(rewritten, server);
    }
    if (!first || KNOWN_ROOTS.has(first)) return handlerFor(DEFAULT_DATABASE)(req, server);
    return json({ error: { code: "not_found", message: `unknown database: ${first}` } }, 404);
  };
}

export function startHttpServer(conductor: Conductor, options: HttpOptions) {
  const serveRequest = options.registry
    ? createRegistryHttpHandler(options.registry, options.token, {
        webhookSecrets: options.webhookSecrets,
        slackInteractive: options.slackInteractive,
        maxBodyBytes: options.maxBodyBytes,
        webhookFreshnessSeconds: options.webhookFreshnessSeconds,
      })
    : createHttpHandler(conductor, options.token, {
        webhookSecrets: options.webhookSecrets,
        slackInteractive: options.slackInteractive,
        maxBodyBytes: options.maxBodyBytes,
        webhookFreshnessSeconds: options.webhookFreshnessSeconds,
      });
  const cardServer = statusBoard(options.registry ? options.registry.get(DEFAULT_DATABASE) : conductor);
  return Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 7717,
    idleTimeout: 0,
    websocket: cardServer.websocket,
    fetch: (req: Request, server: Server<unknown>) => serveRequest(req, server),
  });
}
