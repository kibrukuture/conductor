import { decideApproval, getApproval, listApprovals } from "#src/capabilities/approvals/index.ts";
import { attachPlanBranch } from "#src/capabilities/plans/application/plan-authoring.ts";
import { assertPlanAdmission, preflightPlan } from "#src/capabilities/plans/application/plan-gates.ts";
import type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
import { appendTruthEvent, refreshPlanBranch } from "#src/capabilities/truth/index.ts";
import {
  activatePlan,
  audit,
  cancelPlan as cancelPlanRow,
  pausePlan as pausePlanRow,
  recordClassification,
  resumePlan as resumePlanRow,
  submitPlan as submitPlanRow,
  unblockStep as unblockStepRow,
} from "#src/engine/domain.ts";
import type { ApprovalRow, PlanRow, StepRow } from "#src/engine/rows.ts";
import { getPlan, getPlanSteps, getSession } from "#src/engine/store.ts";
import { ConductorError, hashString, isRecord, mustExist, parseJson } from "#src/shared/core.ts";

export { createPlan, updatePlan } from "#src/capabilities/plans/application/plan-authoring.ts";
export type { PlanLifecycleHost } from "#src/capabilities/plans/application/plan-host.ts";
export { APPROACH_FILE, APPROACH_STEP_KEY } from "#src/capabilities/plans/application/plan-host.ts";

interface StoredClassification {
  score: number;
  reasons: unknown;
  requestHash: string;
  classifierVersion: string;
}

function storedClassification(input: unknown): StoredClassification | null {
  if (!isRecord(input)) return null;
  const { score, requestHash, classifierVersion } = input;
  if (typeof score !== "number" || typeof requestHash !== "string" || typeof classifierVersion !== "string") {
    return null;
  }
  return { score, reasons: input["reasons"], requestHash, classifierVersion };
}

export async function decide(
  host: PlanLifecycleHost,
  approvalId: string,
  decision: "approved" | "denied",
  decidedBy: string,
  reason?: string,
): Promise<ApprovalRow & { token?: string }> {
  const now = host.now;
  const approval = decideApproval(host.db, { id: approvalId, decision, decidedBy, reason, now });
  const payload = parseJson<Record<string, unknown>>(approval.payload_json, {});
  if (payload["scope"] === "attachment" && approval.session_id) {
    const classification = storedClassification(payload["classification"]);
    if (decision === "approved") {
      host.attachSession(approval.session_id, decidedBy);
      if (classification) {
        recordClassification(host.db, approval.session_id, {
          score: classification.score,
          reasons: classification.reasons,
          decision: "attached",
          requestHash: classification.requestHash,
          classifierVersion: classification.classifierVersion,
          now,
        });
      }
    } else if (classification) {
      recordClassification(host.db, approval.session_id, {
        score: classification.score,
        reasons: classification.reasons,
        decision: "declined",
        requestHash: classification.requestHash,
        classifierVersion: classification.classifierVersion,
        now,
      });
    }
  } else if (payload["scope"] === "plan" && approval.plan_id) {
    if (decision === "approved") {
      const approvalPlan = getPlan(host.db, approval.plan_id);
      if (approvalPlan) assertPlanAdmission(host.db, approval.plan_id);
      attachPlanBranch(host, approval.plan_id);
      if (host.workspaceRoot) {
        refreshPlanBranch({ db: host.db, root: host.workspaceRoot, planId: approval.plan_id, now });
      }
      activatePlan(host.db, approval.plan_id, now);
      preflightPlan(host, approval.plan_id);
    } else cancelPlanRow(host.db, approval.plan_id, now, "plan denied");
  } else if (approval.kind === "permission_reply" && approval.session_id) {
    const session = getSession(host.db, approval.session_id);
    const requestId = payload["requestId"];
    if (session && typeof requestId === "string") {
      try {
        await host.runtime.replyPermission(
          session.runtime_session_id,
          requestId,
          decision === "approved" ? "once" : "reject",
        );
      } catch (error) {
        host.logger.warn("permission reply failed", { approvalId, error: String(error) });
      }
    }
  }
  if (approval.kind === "destructive_action" && decision === "approved") {
    const token = crypto.randomUUID().replace(/-/g, "");
    host.db
      .query("UPDATE approvals SET token_hash = ?, updated_at = ? WHERE id = ?")
      .run(hashString(token), now, approvalId);
    return { ...mustExist(getApproval(host.db, approvalId), "row"), token };
  }
  return mustExist(getApproval(host.db, approvalId), "row");
}

export function abandonPlan(host: PlanLifecycleHost, planId: string, reason?: string): PlanRow {
  const now = host.now;
  const plan = getPlan(host.db, planId);
  if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
  appendTruthEvent(host.db, {
    stepId: null,
    runId: null,
    event: "plan.abandoned",
    commitSha: null,
    payload: { planId, branch: plan.branch, reason: reason ?? "abandoned" },
    now,
  });
  if (plan.status !== "done" && plan.status !== "cancelled") {
    cancelPlanRow(host.db, planId, now, reason ?? "abandoned");
  }
  audit(host.db, now, "owner", "plan.abandoned", "plan", planId, undefined, { reason });
  return mustExist(getPlan(host.db, planId), "row");
}

export function submitPlan(host: PlanLifecycleHost, planId: string): { plan: PlanRow; approval: ApprovalRow | null } {
  const now = host.now;
  const draftPlan = getPlan(host.db, planId);
  if (!draftPlan) throw new ConductorError("not_found", `plan ${planId}`);
  assertPlanAdmission(host.db, planId);
  if (host.workspaceRoot) {
    refreshPlanBranch({ db: host.db, root: host.workspaceRoot, planId, now });
  }
  const plan = submitPlanRow(host.db, planId, now);
  if (host.config.policy.autoAcceptPlans) {
    attachPlanBranch(host, planId);
    const activatedPlan = activatePlan(host.db, planId, now);
    preflightPlan(host, planId);
    return { plan: activatedPlan, approval: null };
  }
  const approval = host.requestApproval({
    sessionId: plan.session_id,
    planId,
    kind: "plan_approval",
    payload: { scope: "plan", title: plan.title, steps: getPlanSteps(host.db, planId).length },
    channel: host.config.approvals.channels[0] ?? "cli",
    expiresAt: now + host.config.approvals.planExpiryMinutes * 60_000,
    now,
  });
  return { plan, approval };
}

export function approvePlan(
  host: PlanLifecycleHost,
  planId: string,
  decidedBy: string,
  reason?: string,
): Promise<ApprovalRow> {
  const approval = listApprovals(host.db, "pending").find((a) => a.plan_id === planId && a.kind === "plan_approval");
  if (!approval) throw new ConductorError("not_found", "no pending approval for this plan");
  return decide(host, approval.id, "approved", decidedBy, reason);
}

export function pausePlan(host: PlanLifecycleHost, planId: string): PlanRow {
  return pausePlanRow(host.db, planId, host.now);
}

export function resumePlan(host: PlanLifecycleHost, planId: string): PlanRow {
  const plan = getPlan(host.db, planId);
  if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
  if (plan.status === "paused") assertPlanAdmission(host.db, planId);
  return resumePlanRow(host.db, planId, host.now);
}

export function cancelPlan(host: PlanLifecycleHost, planId: string, reason?: string): PlanRow {
  return cancelPlanRow(host.db, planId, host.now, reason);
}

/** Only a draft has a queue position. The value is the order, not a score. */
export function setPlanPriority(
  host: PlanLifecycleHost,
  planId: string,
  priority: number,
  reason: string | null,
): PlanRow {
  const now = host.now;
  const plan = getPlan(host.db, planId);
  if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
  if (plan.status !== "draft") {
    throw new ConductorError("conflict", `plan ${planId} is ${plan.status}; only a draft has a queue position`);
  }
  const priorityOrder = Math.max(1, Math.min(999, Math.trunc(priority)));
  const changed = host.db
    .query("UPDATE plans SET priority = ?, priority_reason = ?, updated_at = ? WHERE id = ? AND status = 'draft'")
    .run(priorityOrder, reason, now, planId).changes;
  if (changed !== 1) throw new ConductorError("conflict", `plan ${planId} changed while setting its priority`);
  audit(host.db, now, "owner", "plan.priority_changed", "plan", planId, undefined, {
    priority: priorityOrder,
    reason,
  });
  return mustExist(getPlan(host.db, planId), "row");
}

export function unblockStep(host: PlanLifecycleHost, stepId: string): StepRow {
  return unblockStepRow(host.db, stepId, host.now);
}
