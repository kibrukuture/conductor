import { type PlanLifecycleHost, submitPlan } from "#src/capabilities/plans/index.ts";
import { isPlanLanded } from "#src/capabilities/steward/application/landed.ts";
import { selectNext } from "#src/capabilities/steward/application/policy.ts";
import { observeStewardPlan } from "#src/capabilities/steward/application/slot.ts";
import type { StewardAction, StewardDecisionInput } from "#src/capabilities/steward/application/state.ts";
import {
  acquireStewardLease,
  clearStewardLastPlan,
  readStewardState,
  recordDecision,
  renewStewardLease,
  setStewardFailureCount,
} from "#src/capabilities/steward/application/state.ts";
import { stewardView } from "#src/capabilities/steward/application/view.ts";
import type { LandedPorts, LandedResult } from "#src/capabilities/steward/domain/landed.ts";
import { appendTruthEvent, GitHubPullRequestPort, GitPlanRepo } from "#src/capabilities/truth/index.ts";
import { getWorkspaceByRoot } from "#src/engine/domain.ts";

function decisionInput(action: StewardAction, input: Partial<StewardDecisionInput>): StewardDecisionInput {
  return {
    campaignId: null,
    observedPlanId: null,
    observedStatus: null,
    observedFinish: null,
    chosenPlanId: null,
    reason: null,
    mergeCommit: null,
    ...input,
    action,
  };
}

function landedPorts(root: string): LandedPorts {
  const repo = new GitPlanRepo(root);
  const pullRequests = new GitHubPullRequestPort(root);
  return {
    localBranchExists: (branch) => repo.localBranchExists(branch),
    originBranchExists: (branch) => repo.originBranchExists(branch),
    isAncestor: (commit, base) => repo.isAncestor(commit, base),
    findOpenPr: (branch) => pullRequests.findOpenPr(branch),
    findMergedPr: (branch) => pullRequests.findMergedPr(branch),
  };
}

/**
 * One Steward tick. It takes the workspace lease, observes the single slot and
 * either waits, proves the handed-off plan landed, or activates one next draft.
 * The optional ports exist for tests; a tick always passes real git and PR
 * reads. Nothing is written without the current fencing token.
 */
export async function advanceStewardState(host: PlanLifecycleHost, ports?: LandedPorts): Promise<number> {
  const root = host.workspaceRoot;
  if (!root) return 0;
  const workspace = getWorkspaceByRoot(host.db, root);
  if (!workspace) return 0;

  const now = host.now;
  const owner = host.ownerId ?? "steward";
  const ttlMs = host.config.daemon.leaseTtlMs;
  const current = readStewardState(host.db, workspace.id);
  let state = current?.leaseOwner === owner ? null : acquireStewardLease(host.db, workspace.id, owner, now, ttlMs);
  if (current?.leaseOwner === owner) {
    state = renewStewardLease(host.db, workspace.id, owner, now, ttlMs)
      ? readStewardState(host.db, workspace.id)
      : null;
  }
  if (!state) return 0;

  const token = state.fencingToken;
  const stewardSnapshot = stewardView(host.db, workspace.id, now);
  if (!stewardSnapshot) return 0;

  if (state.paused) {
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("paused", { reason: "operator paused the Steward" }),
      now,
    );
    return 0;
  }

  const lastPlanId = state.lastPlanId;
  if (!lastPlanId) {
    const recoveryState = observeStewardPlan(stewardSnapshot, null);
    if (recoveryState.kind === "active" || recoveryState.kind === "awaiting_approval") {
      recordDecision(
        host.db,
        workspace.id,
        token,
        decisionInput(recoveryState.kind === "awaiting_approval" ? "awaiting_approval" : "handoff", {
          campaignId: recoveryState.plan.campaignId,
          observedPlanId: recoveryState.plan.id,
          observedStatus: recoveryState.plan.status,
          observedFinish: recoveryState.plan.finish?.finishStatus ?? null,
          chosenPlanId: recoveryState.plan.id,
          reason: "recovered the active plan after a restart",
        }),
        now,
      );
      return 0;
    }
  }

  const slotState = observeStewardPlan(stewardSnapshot, lastPlanId);
  if (slotState.kind === "active") {
    if (slotState.hasMultipleActivePlans) {
      const activeCount = stewardSnapshot.plans.filter((plan) => plan.status === "active").length;
      recordDecision(
        host.db,
        workspace.id,
        token,
        decisionInput("multiple_active", {
          observedPlanId: slotState.plan.id,
          observedStatus: slotState.plan.status,
          reason: `${activeCount} active plans in the workspace; kept ${slotState.plan.id}`,
        }),
        now,
      );
    }
    return 0;
  }

  if (slotState.kind === "blocked") {
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("waiting", {
        observedPlanId: slotState.plan.id,
        observedStatus: slotState.plan.status,
        reason: `plan ${slotState.plan.id} is blocked`,
      }),
      now,
    );
    return 0;
  }

  if (slotState.kind === "paused") {
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("waiting", {
        observedPlanId: slotState.plan.id,
        observedStatus: slotState.plan.status,
        reason: `plan ${slotState.plan.id} is paused`,
      }),
      now,
    );
    return 0;
  }

  if (slotState.kind === "awaiting_approval") {
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("awaiting_approval", {
        observedPlanId: slotState.plan.id,
        observedStatus: slotState.plan.status,
        reason: `plan ${slotState.plan.id} is waiting for approval`,
      }),
      now,
    );
    return 0;
  }

  if (slotState.kind === "done") {
    let landedCheck: LandedResult;
    try {
      landedCheck = await isPlanLanded(host.db, ports ?? landedPorts(root), slotState.plan.id, "master");
    } catch (error) {
      recordDecision(
        host.db,
        workspace.id,
        token,
        decisionInput("finish_gap", {
          observedPlanId: slotState.plan.id,
          observedStatus: slotState.plan.status,
          reason: `landed predicate failed: ${String(error)}`,
        }),
        now,
      );
      return 0;
    }
    if (!landedCheck.landed) {
      recordDecision(
        host.db,
        workspace.id,
        token,
        decisionInput("finish_gap", {
          observedPlanId: slotState.plan.id,
          observedStatus: slotState.plan.status,
          observedFinish: slotState.plan.finish?.finishStatus ?? null,
          reason: `missing: ${landedCheck.missing.join(", ")}`,
          mergeCommit: slotState.plan.finish?.mergeCommit ?? null,
        }),
        now,
      );
      return 0;
    }
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("landed", {
        observedPlanId: slotState.plan.id,
        observedStatus: slotState.plan.status,
        observedFinish: slotState.plan.finish?.finishStatus ?? null,
        reason: "every landed fact agrees",
        mergeCommit: slotState.plan.finish?.mergeCommit ?? null,
      }),
      now,
    );
    if (!clearStewardLastPlan(host.db, workspace.id, token, now)) return 0;
  }

  if (slotState.kind === "cancelled") {
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("abandoned", {
        observedPlanId: slotState.plan.id,
        observedStatus: slotState.plan.status,
        reason: `plan ${slotState.plan.id} was cancelled`,
      }),
      now,
    );
    if (!clearStewardLastPlan(host.db, workspace.id, token, now)) return 0;
  }

  const selectionDecision = selectNext(host.db, stewardSnapshot);
  if ("reason" in selectionDecision) {
    const action: StewardAction = selectionDecision.reason === "empty" ? "pool_empty" : selectionDecision.reason;
    recordDecision(host.db, workspace.id, token, decisionInput(action, { reason: selectionDecision.detail }), now);
    return 0;
  }

  if (stewardSnapshot.runs.length > 0) {
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("waiting_for_capacity", {
        chosenPlanId: selectionDecision.planId,
        reason: "a run is still queued or running in the workspace",
      }),
      now,
    );
    return 0;
  }

  try {
    const submitted = submitPlan(host, selectionDecision.planId);
    if (submitted.approval) {
      recordDecision(
        host.db,
        workspace.id,
        token,
        decisionInput("awaiting_approval", {
          chosenPlanId: selectionDecision.planId,
          reason: "approval requested by submitPlan",
        }),
        now,
      );
      return 0;
    }
    const handoffDecision = recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("handoff", {
        chosenPlanId: selectionDecision.planId,
        reason: "plan activated by the Steward",
      }),
      now,
    );
    setStewardFailureCount(host.db, workspace.id, token, 0, now);
    if (handoffDecision.isInserted) {
      appendTruthEvent(host.db, {
        stepId: null,
        runId: null,
        event: "steward.handoff",
        commitSha: null,
        payload: {
          workspaceId: workspace.id,
          planId: selectionDecision.planId,
          chosenPlanId: selectionDecision.planId,
          token,
          key: handoffDecision.decision.idempotencyKey,
        },
        now,
      });
    }
    return 1;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("refused", { chosenPlanId: selectionDecision.planId, reason }),
      now,
    );
    setStewardFailureCount(
      host.db,
      workspace.id,
      token,
      (stewardSnapshot.stewardState?.consecutiveFailures ?? 0) + 1,
      now,
    );
    return 0;
  }
}
