import type { Database } from "bun:sqlite";
import { enqueueOutbox } from "../../../engine/domain";
import type { ApprovalRow } from "../../../engine/rows";
import type { Notifier } from "../../../runtime/notify";
import type { ConductorConfig } from "../../../shared/config";
import { ConductorError, hashString, parseJson } from "../../../shared/core";
import type { Logger } from "../../../shared/logging";
import type { Metrics } from "../../../telemetry/metrics";
import { consumeApprovalToken as consumeApprovalTokenRow } from "./consume-approval-token";
import { createApproval } from "./create-approval";
import { getApproval } from "./decide-approval";

type ApprovalInput = Parameters<typeof createApproval>[1];

/** What an approval flow reads and where it delivers. */
export interface ApprovalHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly logger: Logger;
  readonly metrics?: Metrics;
  readonly notifiers: Notifier[];
}

/**
 * Approval creation is durable first, notification second: the row and an
 * outbox entry commit together, and the worker delivers to every channel.
 */
export function requestApproval(host: ApprovalHost, input: ApprovalInput): ApprovalRow {
  const approval = createApproval(host.db, input);
  const pending = (host.db.query("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get() as { n: number })
    .n;
  host.metrics?.gauge("approvals_pending", pending);
  enqueueOutbox(host.db, {
    topic: "approval.created",
    payload: { approvalId: approval.id },
    dedupeKey: `approval:${approval.id}`,
    now: input.now,
  });
  return approval;
}

export async function notifyApproval(host: ApprovalHost, approvalId: string): Promise<void> {
  const approval = getApproval(host.db, approvalId);
  if (!approval || host.notifiers.length === 0) return;
  const payload = parseJson<Record<string, unknown>>(approval.payload_json, {});
  const message = {
    title: approval.kind,
    body: JSON.stringify(payload).slice(0, 1000),
    approvalId: approval.id,
    url: typeof payload.url === "string" ? payload.url : undefined,
  };
  const causes: string[] = [];
  const deliveries = await Promise.allSettled(
    host.notifiers.map(async (notifier) => {
      try {
        await notifier.send(message);
      } catch (error) {
        causes.push(`${notifier.id}: ${error instanceof Error ? error.message : String(error)}`);
        host.logger.warn("approval notification failed", { notifier: notifier.id, approvalId, error: String(error) });
        throw error;
      }
    }),
  );
  if (deliveries.every((result) => result.status === "rejected")) {
    // Keep the causes: the outbox needs to tell an outage from a bad payload.
    throw new ConductorError("internal", `every approval channel failed: ${causes.join("; ")}`, { approvalId }, true);
  }
}

export function issueApprovalToken(
  host: ApprovalHost,
  input: {
    kind: string;
    sessionId?: string | null;
    planId?: string | null;
    stepId?: string | null;
    payload: unknown;
  },
): { approval: ApprovalRow; token: string } {
  const token = crypto.randomUUID().replace(/-/g, "");
  const now = host.now;
  const approval = requestApproval(host, {
    sessionId: input.sessionId ?? null,
    planId: input.planId ?? null,
    stepId: input.stepId ?? null,
    kind: input.kind,
    payload: input.payload,
    channel: "mcp",
    expiresAt: now + host.config.approvals.mergeExpiryMinutes * 60_000,
    tokenHash: hashString(token),
    now,
  });
  return { approval, token };
}

export function consumeToken(host: ApprovalHost, token: string, kinds: string[]): ApprovalRow {
  return consumeApprovalTokenRow(host.db, token, kinds, host.now);
}

export function requireDestructive(
  host: ApprovalHost,
  token: string | undefined,
  kinds: string[],
  request: { planId?: string | null; stepId?: string | null; sessionId?: string | null; payload: unknown },
): ApprovalRow {
  if (token) return consumeToken(host, token, kinds);
  const { approval } = issueApprovalToken(host, {
    kind: "destructive_action",
    planId: request.planId,
    stepId: request.stepId,
    sessionId: request.sessionId,
    payload: request.payload,
  });
  throw new ConductorError("approval_required", "approval required for this destructive action", {
    approvalId: approval.id,
  });
}
