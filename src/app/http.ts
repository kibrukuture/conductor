import { stepInputsArg, stringArg } from "#src/app/mcp/args.ts";
import { listApprovals } from "#src/capabilities/approvals/index.ts";
import { listEvents } from "#src/capabilities/events/index.ts";
import { getPlan, getPlanSteps, getStep, listPlans } from "#src/capabilities/plans/index.ts";
import { getSession, listSessions } from "#src/capabilities/sessions/index.ts";
import { blockStep, completeStepManually, listBudgets, listTasks } from "#src/engine/domain.ts";
import { DEFAULT_DATABASE, type Registry } from "#src/engine/registry.ts";
import type { Conductor } from "#src/engine/service.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { constantTimeEquals, extractChallenge, normalizeWebhook, verifySignature } from "#src/runtime/webhooks.ts";
import { ConductorError, isOneOf, mustExist, parseJson, row as rowOf, textOf } from "#src/shared/core.ts";

const PLAN_STATUSES = ["draft", "awaiting_approval", "active", "paused", "blocked", "done", "cancelled"] as const;
const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "cancelled"] as const;

export interface HttpOptions {
  token: string;
  hostname?: string;
  port?: number;
  /** Per-integration webhook secrets. Without one, that webhook is rejected. */
  webhookSecrets?: Record<string, string>;
  /** Accept Slack approval buttons at /webhooks/slack/interactive. */
  slackInteractive?: boolean;
  /** Serve several named databases from one listener. */
  registry?: Registry;
  maxBodyBytes?: number;
  webhookFreshnessSeconds?: number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof ConductorError) {
    return json(
      { error: { code: error.code, message: error.message, details: error.details, retryable: error.retryable } },
      error.code === "not_found"
        ? 404
        : error.code === "conflict"
          ? 409
          : error.code === "policy_denied"
            ? 403
            : error.code === "approval_required"
              ? 428
              : 400,
    );
  }
  return json({ error: { code: "internal", message: error instanceof Error ? error.message : String(error) } }, 500);
}

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

/** Reads a body with a hard size cap, so a large request cannot exhaust memory. */
async function readLimited(req: Request, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new ConductorError("invalid_input", "request body too large");
  const text = await req.text();
  if (text.length > maxBytes) throw new ConductorError("invalid_input", "request body too large");
  return text;
}

async function body(req: Request, maxBytes?: number): Promise<Record<string, unknown>> {
  if (!req.body) return {};
  try {
    return recordOf(JSON.parse(await readLimited(req, maxBytes)));
  } catch {
    return {};
  }
}

export function createHttpHandler(
  conductor: Conductor,
  token: string,
  options: Pick<HttpOptions, "webhookSecrets" | "slackInteractive" | "maxBodyBytes" | "webhookFreshnessSeconds"> = {},
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method;

    // Slack approval buttons: signed, urlencoded, and answered with 200.
    if (parts[0] === "webhooks" && parts[1] === "slack" && parts[2] === "interactive" && method === "POST") {
      const raw = await req.text();
      const secret = options.webhookSecrets?.slack;
      if (!options.slackInteractive || !secret) {
        return json({ error: { code: "unauthorized", message: "slack interactive is not configured" } }, 401);
      }
      const timestamp = req.headers.get("x-slack-request-timestamp") ?? "";
      const nowSeconds = Math.floor(conductor.clock.now() / 1000);
      const fresh =
        Number.isFinite(Number(timestamp)) &&
        Math.abs(nowSeconds - Number(timestamp)) <= (options.webhookFreshnessSeconds ?? 300);
      if (!fresh || !verifySignature(secret, `v0:${timestamp}:${raw}`, req.headers.get("x-slack-signature"))) {
        return json({ error: { code: "unauthorized", message: "bad slack signature" } }, 401);
      }
      const params = new URLSearchParams(raw);
      const payload = parseJson<{ user?: { username?: string }; actions?: { action_id?: string; value?: string }[] }>(
        params.get("payload") ?? "{}",
        {},
      );
      const decidedBy = payload.user?.username ?? "slack";
      const outcomes: { approvalId: string; decision: string; error?: string }[] = [];
      for (const action of payload.actions ?? []) {
        const approvalId = action.value;
        if (!approvalId || (action.action_id !== "conductor_approve" && action.action_id !== "conductor_deny"))
          continue;
        const decision = action.action_id === "conductor_approve" ? "approved" : "denied";
        try {
          await conductor.decide(approvalId, decision, decidedBy, "slack");
          outcomes.push({ approvalId, decision });
        } catch (error) {
          outcomes.push({ approvalId, decision, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return json({});
    }

    // Webhooks authenticate with their provider signature, not the bearer token.
    if (parts[0] === "webhooks" && parts.length === 2 && method === "POST") {
      const integration = parts[1] ?? "";
      let raw: string;
      try {
        raw = await readLimited(req, options.maxBodyBytes);
      } catch {
        return json({ error: { code: "invalid_input", message: "request body too large" } }, 413);
      }
      const secret = options.webhookSecrets?.[integration];
      if (!secret) {
        return json(
          { error: { code: "unauthorized", message: `no webhook secret configured for ${integration}` } },
          401,
        );
      }
      let ok = false;
      if (integration === "github") {
        ok = verifySignature(secret, raw, req.headers.get("x-hub-signature-256"));
      } else if (integration === "slack") {
        const timestamp = req.headers.get("x-slack-request-timestamp") ?? "";
        // A signed request is only fresh for five minutes, otherwise it can be replayed.
        const nowSeconds = Math.floor(conductor.clock.now() / 1000);
        const fresh =
          Number.isFinite(Number(timestamp)) &&
          Math.abs(nowSeconds - Number(timestamp)) <= (options.webhookFreshnessSeconds ?? 300);
        ok = fresh && verifySignature(secret, `v0:${timestamp}:${raw}`, req.headers.get("x-slack-signature"));
      } else {
        ok = constantTimeEquals(secret, req.headers.get("x-webhook-secret"));
      }
      if (!ok) return json({ error: { code: "unauthorized", message: "bad webhook signature" } }, 401);
      const challenge = extractChallenge(raw);
      if (challenge) return json({ challenge });
      const events = normalizeWebhook(integration, req.headers, raw, conductor.clock.now());
      let inserted = 0;
      for (const event of events) if (conductor.ingestIntegrationEvent(event)) inserted++;
      return json({ accepted: events.length, inserted }, 202);
    }

    const auth = req.headers.get("authorization");
    // Constant-time comparison: a bearer token must not leak through timing.
    if (!auth || !constantTimeEquals(auth, `Bearer ${token}`)) {
      return json({ error: { code: "unauthorized", message: "missing or invalid bearer token" } }, 401);
    }
    try {
      if (parts.length === 0 || (parts[0] === "health" && parts.length === 1 && method === "GET")) {
        const integrity = mustExist(
          rowOf<{ integrity_check: string }>(conductor.db.query("PRAGMA integrity_check").get()),
          "row",
        );
        return json({ ok: integrity.integrity_check === "ok", version: "0.1.0", daemon: conductor.ownerId });
      }
      if (parts[0] === "status" && parts.length === 1 && method === "GET") return json(conductor.status());
      if (parts[0] === "sessions") {
        if (parts.length === 1 && method === "GET") return json(listSessions(conductor.db));
        if (parts.length === 2 && method === "GET") {
          const session = getSession(conductor.db, parts[1] ?? "");
          if (!session) throw new ConductorError("not_found", `session ${parts[1]}`);
          return json({ ...session, reasons: parseJson(session.classification_reasons_json, []) });
        }
        if (parts.length === 3 && method === "POST") {
          const payload = await body(req, options.maxBodyBytes);
          const request = textOf(payload.request);
          if (parts[2] === "classify") return json(conductor.requestAttachment(parts[1] ?? "", request));
          if (parts[2] === "promote") return json(conductor.promote(parts[1] ?? "", request, "http"));
          if (parts[2] === "detach") {
            conductor.detachSession(parts[1] ?? "", "http");
            return json({ detached: true });
          }
        }
      }
      if (parts[0] === "plans") {
        if (parts.length === 1 && method === "GET") {
          const planStatus = url.searchParams.get("status");
          return json(listPlans(conductor.db, isOneOf(planStatus, PLAN_STATUSES) ? planStatus : undefined));
        }
        if (parts.length === 1 && method === "POST") {
          const payload = await body(req, options.maxBodyBytes);
          return json(
            conductor.createPlan({
              sessionId: String(payload.sessionId),
              title: String(payload.title),
              goal: String(payload.goal),
              steps: stepInputsArg({ steps: payload.steps }, "steps") ?? [],
            }),
            201,
          );
        }
        if (parts.length === 2 && method === "GET") {
          const plan = getPlan(conductor.db, parts[1] ?? "");
          if (!plan) throw new ConductorError("not_found", `plan ${parts[1]}`);
          return json({ plan, steps: getPlanSteps(conductor.db, plan.id) });
        }
        if (parts.length === 3 && method === "POST") {
          const payload = await body(req, options.maxBodyBytes);
          if (parts[2] === "approve")
            return json(await conductor.approvePlan(parts[1] ?? "", textOf(payload.decidedBy ?? "http")));
          if (parts[2] === "pause") return json(conductor.pausePlan(parts[1] ?? ""));
          if (parts[2] === "resume") return json(conductor.resumePlan(parts[1] ?? ""));
          if (parts[2] === "submit") return json(conductor.submitPlan(parts[1] ?? ""));
        }
      }
      if (parts[0] === "steps") {
        if (parts.length === 1 && method === "GET") {
          const status = url.searchParams.get("status");
          const rows = status
            ? conductor.db.query("SELECT * FROM steps WHERE status = ? ORDER BY created_at").all(status)
            : conductor.db.query("SELECT * FROM steps ORDER BY created_at").all();
          return json(rows);
        }
        if (parts.length === 3 && method === "POST") {
          const payload = await body(req, options.maxBodyBytes);
          const step = getStep(conductor.db, parts[1] ?? "");
          if (!step) throw new ConductorError("not_found", `step ${parts[1]}`);
          if (parts[2] === "done") return json(completeStepManually(conductor.db, step.id, conductor.clock.now()));
          if (parts[2] === "block") {
            return json(blockStep(conductor.db, step.id, conductor.clock.now(), stringArg(payload, "reason")));
          }
          if (parts[2] === "start") return json({ started: await conductor.startStep(step.id) });
          if (parts[2] === "unblock") return json(conductor.unblockStep(step.id));
        }
      }
      if (parts[0] === "approvals") {
        if (parts.length === 1 && method === "GET") {
          const approvalStatus = url.searchParams.get("status");
          return json(
            listApprovals(conductor.db, isOneOf(approvalStatus, APPROVAL_STATUSES) ? approvalStatus : undefined),
          );
        }
        if (parts.length === 3 && method === "POST") {
          const payload = await body(req, options.maxBodyBytes);
          const decision = parts[2] === "approve" ? "approved" : parts[2] === "deny" ? "denied" : null;
          if (!decision) throw new ConductorError("invalid_input", `unknown approval action ${parts[2]}`);
          return json(
            await conductor.decide(
              parts[1] ?? "",
              decision,
              textOf(payload.decidedBy ?? "http"),
              stringArg(payload, "reason"),
            ),
          );
        }
      }
      if (parts[0] === "budgets" && parts.length === 1 && method === "GET") return json(listBudgets(conductor.db));
      if (parts[0] === "events" && parts.length === 1 && method === "GET")
        return json(listEvents(conductor.db, Number(url.searchParams.get("limit") ?? 100)));
      if (parts[0] === "tasks" && parts.length === 1 && method === "GET") return json(listTasks(conductor.db));
      if (parts[0] === "stop" && parts.length === 1 && method === "POST") {
        const payload = await body(req, options.maxBodyBytes);
        conductor.stop(textOf(payload.reason ?? "http stop"), "http");
        return json({ stopped: true });
      }
      return json({ error: { code: "not_found", message: `no route for ${method} ${url.pathname}` } }, 404);
    } catch (error) {
      return errorResponse(error);
    }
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
): (req: Request) => Promise<Response> {
  const handlers = new Map<string, (req: Request) => Promise<Response>>();
  const handlerFor = (name: string) => {
    let handler = handlers.get(name);
    if (!handler) {
      handler = createHttpHandler(registry.get(name), token, options);
      handlers.set(name, handler);
    }
    return handler;
  };
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const segments = url.pathname.split("/").filter(Boolean);
    const first = segments[0];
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
      return handlerFor(first)(rewritten);
    }
    if (!first || KNOWN_ROOTS.has(first)) return handlerFor(DEFAULT_DATABASE)(req);
    return json({ error: { code: "not_found", message: `unknown database: ${first}` } }, 404);
  };
}

export function startHttpServer(conductor: Conductor, options: HttpOptions) {
  const handler = options.registry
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
  return Bun.serve({
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 7717,
    fetch: handler,
  });
}
