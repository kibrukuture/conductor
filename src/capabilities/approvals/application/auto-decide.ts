import type { Database } from "bun:sqlite";
import { requestFromPayload, resolvePermission } from "../../../agent/policy";
import type { ApprovalRow } from "../../../engine/rows";
import type { ConductorConfig } from "../../../shared/config";
import { parseJson } from "../../../shared/core";
import type { Logger } from "../../../shared/logging";
import { listApprovals } from "./decide-approval";

/** The state an automatic permission decision reads. */
export interface AutoDecideHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly logger: Logger;
  decide(approvalId: string, decision: "approved" | "denied", decidedBy: string, reason?: string): Promise<ApprovalRow>;
}

/**
 * Resolve permission approvals by risk instead of by hand. In `safe` mode a
 * bounded, reversible action is approved automatically, an unfamiliar one is
 * left for a human, and a forbidden one is denied. This is what keeps the
 * operator out of the approve/deny loop for routine work.
 */
export async function autoDecideApprovals(host: AutoDecideHost, limit = 50): Promise<number> {
  const mode = host.config.policy.permissionMode;
  if (mode === "ask") return 0;
  const pending = listApprovals(host.db, "pending")
    .filter((approval) => approval.kind === "permission_reply")
    .slice(0, limit);
  let decided = 0;
  for (const approval of pending) {
    const payload = parseJson<Record<string, unknown>>(approval.payload_json, {});
    const request = requestFromPayload((payload.request as Record<string, unknown> | undefined) ?? payload);
    const verdict = resolvePermission(request, mode);
    if (verdict.action === "approve" || verdict.action === "deny") {
      try {
        await host.decide(approval.id, verdict.action === "approve" ? "approved" : "denied", "policy", verdict.rule);
        decided++;
      } catch (error) {
        host.logger.warn("policy decision failed", { approvalId: approval.id, error: String(error) });
      }
    }
  }
  return decided;
}
