import type { Registry } from "#src/engine/registry.ts";
import { recordOf } from "#src/runtime/payloads.ts";
import { ConductorError } from "#src/shared/core.ts";

export interface HttpOptions {
  token: string;
  hostname?: string | undefined;
  port?: number | undefined;
  /** Per-integration webhook secrets. Without one, that webhook is rejected. */
  webhookSecrets?: Record<string, string> | undefined;
  /** Accept Slack approval buttons at /webhooks/slack/interactive. */
  slackInteractive?: boolean | undefined;
  /** Serve several named databases from one listener. */
  registry?: Registry | undefined;
  maxBodyBytes?: number | undefined;
  webhookFreshnessSeconds?: number | undefined;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function errorResponse(error: unknown): Response {
  if (error instanceof ConductorError) {
    return json(
      { error: { code: error.code, message: error.message, details: error.details, isRetryable: error.isRetryable } },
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
export async function readLimited(req: Request, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new ConductorError("invalid_input", "request body too large");
  const text = await req.text();
  if (text.length > maxBytes) throw new ConductorError("invalid_input", "request body too large");
  return text;
}

export async function body(req: Request, maxBytes?: number): Promise<Record<string, unknown>> {
  if (!req.body) return {};
  try {
    return recordOf(JSON.parse(await readLimited(req, maxBytes)));
  } catch {
    return {};
  }
}
