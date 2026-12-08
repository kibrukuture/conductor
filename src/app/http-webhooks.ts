import type { Conductor } from "#src/engine/service.ts";
import { constantTimeEquals, extractChallenge, normalizeWebhook, verifySignature } from "#src/runtime/webhooks.ts";
import { parseJson } from "#src/shared/core.ts";
import { type HttpOptions, json, readLimited } from "#src/app/http-support.ts";

export async function handleWebhookRequest(
  conductor: Conductor,
  req: Request,
  parts: string[],
  method: string,
  options: Pick<HttpOptions, "webhookSecrets" | "slackInteractive" | "maxBodyBytes" | "webhookFreshnessSeconds">,
): Promise<Response | null> {
// Slack approval buttons: signed, urlencoded, and answered with 200.
    if (parts[0] === "webhooks" && parts[1] === "slack" && parts[2] === "interactive" && method === "POST") {
      const raw = await req.text();
      const secret = options.webhookSecrets?.["slack"];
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
      let isValid = false;
      if (integration === "github") {
        isValid = verifySignature(secret, raw, req.headers.get("x-hub-signature-256"));
      } else if (integration === "slack") {
        const timestamp = req.headers.get("x-slack-request-timestamp") ?? "";
        // A signed request is only fresh for five minutes, otherwise it can be replayed.
        const nowSeconds = Math.floor(conductor.clock.now() / 1000);
        const fresh =
          Number.isFinite(Number(timestamp)) &&
          Math.abs(nowSeconds - Number(timestamp)) <= (options.webhookFreshnessSeconds ?? 300);
        isValid = fresh && verifySignature(secret, `v0:${timestamp}:${raw}`, req.headers.get("x-slack-signature"));
      } else {
        isValid = constantTimeEquals(secret, req.headers.get("x-webhook-secret"));
      }
      if (!isValid) return json({ error: { code: "unauthorized", message: "bad webhook signature" } }, 401);
      const challenge = extractChallenge(raw);
      if (challenge) return json({ challenge });
      const events = normalizeWebhook(integration, req.headers, raw, conductor.clock.now());
      let inserted = 0;
      for (const event of events) if (conductor.ingestIntegrationEvent(event)) inserted++;
      return json({ accepted: events.length, inserted }, 202);
    }
  return null;
}
