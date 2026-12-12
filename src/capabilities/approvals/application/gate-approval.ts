import type { Database } from "bun:sqlite";
import { getApproval } from "#src/capabilities/approvals/application/decide-approval.ts";
import { audit } from "#src/engine/domain.ts";
import type { ApprovalRow } from "#src/engine/rows.ts";
import { asRecord, parseJson } from "#src/shared/core.ts";
import { isGateFile } from "#src/shared/gates.ts";

/**
 * A gate change is an explicit act: a destructive approval names the gate
 * paths, and the commit references the approval id. The id is public; the
 * one-time token is not written to git.
 */

export interface GateApprovalRequest {
  readonly paths: readonly string[];
  readonly reason: string;
  readonly sessionId?: string | null;
  readonly planId?: string | null;
  readonly stepId?: string | null;
}

export function requestGateApproval(
  host: {
    db: Database;
    now: number;
    config: { approvals: { mergeExpiryMinutes: number } };
    requestApproval: (input: {
      sessionId: string | null;
      planId: string | null;
      stepId: string | null;
      kind: string;
      payload: unknown;
      channel: string;
      expiresAt: number;
      now: number;
    }) => ApprovalRow;
  },
  input: GateApprovalRequest,
): ApprovalRow {
  const paths = input.paths.filter(isGateFile);
  return host.requestApproval({
    sessionId: input.sessionId ?? null,
    planId: input.planId ?? null,
    stepId: input.stepId ?? null,
    kind: "destructive_action",
    payload: { scope: "gate", paths, reason: input.reason },
    channel: "cli",
    expiresAt: host.now + host.config.approvals.mergeExpiryMinutes * 60_000,
    now: host.now,
  });
}

export function gateApprovalId(message: string): string | null {
  const line = message.split("\n").find((entry) => entry.startsWith("Conductor-Approval:"));
  return line?.slice("Conductor-Approval:".length).trim() || null;
}

export interface GateApprovalCheck {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly approvalId: string | null;
}

/** The approval must be granted, a destructive action, and cover every path. */
export function checkGateApproval(
  db: Database,
  approvalId: string | null,
  changedPaths: readonly string[],
): GateApprovalCheck {
  const gatePaths = changedPaths.filter(isGateFile);
  if (gatePaths.length === 0) return { ok: true, reason: null, approvalId };
  if (!approvalId) return { ok: false, reason: "a gate change needs a Conductor-Approval id", approvalId: null };
  const approval = getApproval(db, approvalId);
  if (!approval) return { ok: false, reason: `approval ${approvalId} does not exist`, approvalId };
  if (approval.kind !== "destructive_action") {
    return { ok: false, reason: `approval ${approvalId} is not a destructive action`, approvalId };
  }
  if (approval.status !== "approved") {
    return { ok: false, reason: `approval ${approvalId} is ${approval.status}, not approved`, approvalId };
  }
  const payload: unknown = parseJson(approval.payload_json, {});
  const payloadRecord = asRecord(payload);
  if (payloadRecord?.["scope"] !== "gate" || !Array.isArray(payloadRecord["paths"])) {
    return { ok: false, reason: `approval ${approvalId} does not cover a gate change`, approvalId };
  }
  const paths = payloadRecord["paths"].filter((entry) => typeof entry === "string");
  const isMissing = gatePaths.filter((path) => !paths.includes(path));
  if (isMissing.length > 0) {
    return { ok: false, reason: `approval ${approvalId} does not cover ${isMissing.join(", ")}`, approvalId };
  }
  return { ok: true, reason: null, approvalId };
}

/** Checks a commit message and records the decision in the audit log. */
export function authorizeGateChange(
  db: Database,
  message: string,
  changedPaths: readonly string[],
  now: number,
): GateApprovalCheck {
  const check = checkGateApproval(db, gateApprovalId(message), changedPaths);
  audit(
    db,
    now,
    "system",
    check.ok ? "gate.change_approved" : "gate.change_refused",
    "gate",
    check.approvalId ?? "none",
    undefined,
    {
      paths: changedPaths.filter(isGateFile),
      reason: check.reason,
    },
  );
  return check;
}
