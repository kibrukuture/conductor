import type { Database } from "bun:sqlite";
import { z } from "zod";
import { type PlanLifecycleHost, submitPlan } from "#src/capabilities/plans/index.ts";
import { handoffDecisionInput, preflightHandoff } from "#src/capabilities/steward/application/handoff-preflight.ts";
import { isPlanLanded } from "#src/capabilities/steward/application/landed.ts";
import { clearStewardLastPlan, setStewardLastPlan } from "#src/capabilities/steward/application/last-plan.ts";
import { conflictingActivePlans } from "#src/capabilities/steward/application/multiple-active.ts";
import { selectNext } from "#src/capabilities/steward/application/policy.ts";
import { setStewardProgressAt } from "#src/capabilities/steward/application/progress.ts";
import { competingStewardPlans, observeStewardPlan } from "#src/capabilities/steward/application/slot.ts";
import type { StewardAction, StewardDecisionInput } from "#src/capabilities/steward/application/state.ts";
import {
  acquireStewardLease,
  readStewardState,
  recordDecision,
  renewStewardLease,
  setStewardFailureCount,
} from "#src/capabilities/steward/application/state.ts";
import type { StewardPlan, StewardView } from "#src/capabilities/steward/application/view.ts";
import { stewardView } from "#src/capabilities/steward/application/view.ts";
import type { LandedPorts, LandedResult } from "#src/capabilities/steward/domain/landed.ts";
import { STEWARD_STALL_MS } from "#src/capabilities/steward/domain/timing.ts";
import {
  GitHubPullRequestPort,
  GitPlanRepo,
  hasOrigin,
  LocalPlanRepo,
  mainBranch,
} from "#src/capabilities/truth/index.ts";
import { audit, transition } from "#src/engine/domain/audit.ts";
import { getWorkspaceByRoot } from "#src/engine/domain.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";

const lastPlanEventRowSchema = z.object({ event: z.string(), commit_sha: z.string().nullable() });

const planSessionIdRowSchema = z.object({ session_id: z.string() });

const isSessionBusyRowSchema = z.object({ busy: z.number() });

const isResolvedRowSchema = z.object({ present: z.number() });

function decisionInput(action: StewardAction, input: Partial<StewardDecisionInput>): StewardDecisionInput {
  return {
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
  const hasRemoteOrigin = hasOrigin(root);
  const repo = hasRemoteOrigin ? new GitPlanRepo(root) : new LocalPlanRepo(root);
  const pullRequests = new GitHubPullRequestPort(root);
  return {
    localBranchExists: (branch) => repo.localBranchExists(branch),
    originBranchExists: (branch) => repo.originBranchExists(branch),
    isAncestor: (commit, base) => repo.isAncestor(commit, base),
    // A project with no remote has no pull requests to ask about.
    findOpenPr: (branch) => (hasRemoteOrigin ? pullRequests.findOpenPr(branch) : Promise.resolve(null)),
    findMergedPr: (branch) => (hasRemoteOrigin ? pullRequests.findMergedPr(branch) : Promise.resolve(null)),
  };
}

function planProgressAt(stewardSnapshot: StewardView, plan: StewardPlan): number {
  const stepIds = new Set(plan.steps.map((step) => step.id));
  const stepTime = plan.steps.reduce((latest, step) => Math.max(latest, step.updatedAt), 0);
  const runTime = stewardSnapshot.runs
    .filter((run) => stepIds.has(run.stepId))
    .reduce((latest, run) => Math.max(latest, run.updatedAt), 0);
  return Math.max(stepTime, runTime);
}

function lastPlanEvent(db: Database, planId: string): { event: string; commitSha: string | null } | null {
  const event = checkedRow(
    lastPlanEventRowSchema,
    db
      .query(
        `SELECT e.event, e.commit_sha FROM truth_events e
         JOIN steps s ON s.id = e.step_id
         WHERE s.plan_id = ?
         ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1`,
      )
      .get(planId),
  );
  return event ? { event: event.event, commitSha: event.commit_sha } : null;
}

function planSessionId(db: Database, planId: string): string | null {
  return (
    checkedRow(planSessionIdRowSchema, db.query("SELECT session_id FROM plans WHERE id = ?").get(planId))?.session_id ??
    null
  );
}

function isSessionBusy(db: Database, planId: string): boolean {
  const busy = checkedRow(
    isSessionBusyRowSchema,
    db
      .query(
        `SELECT CASE WHEN s.thread_busy_since IS NULL THEN 0 ELSE 1 END AS busy
         FROM plans p JOIN sessions s ON s.id = p.session_id WHERE p.id = ?`,
      )
      .get(planId),
  );
  return busy?.busy === 1;
}

function increaseFailureCount(
  host: PlanLifecycleHost,
  stewardSnapshot: StewardView,
  workspaceId: string,
  token: number,
  now: number,
): number {
  const failures = (stewardSnapshot.stewardState?.consecutiveFailures ?? 0) + 1;
  setStewardFailureCount(host.db, workspaceId, token, failures, now);
  return failures;
}

function recordCircuitOpenIfNeeded(
  host: PlanLifecycleHost,
  workspaceId: string,
  token: number,
  failures: number,
  now: number,
): void {
  if (failures < 3) return;
  recordDecision(
    host.db,
    workspaceId,
    token,
    decisionInput("circuit_open", { reason: `${failures} consecutive Steward failures; resume to reset` }),
    now,
  );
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

  if (state.consecutiveFailures >= 3) {
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("circuit_open", { reason: `${state.consecutiveFailures} consecutive failures; resume to reset` }),
      now,
    );
    return 0;
  }

  let lastPlanId = state.lastPlanId;
  if (!lastPlanId) {
    const hasActive = stewardSnapshot.plans.some((plan) => plan.status === "active");
    if (!hasActive) {
      const isResolved = (planId: string, action: StewardAction): boolean =>
        checkedRow(
          isResolvedRowSchema,
          host.db
            .query(
              `SELECT 1 AS present FROM steward_decisions
               WHERE workspace_id = ? AND observed_plan_id = ? AND action = ? LIMIT 1`,
            )
            .get(workspace.id, planId, action),
        ) !== null;
      const donePlan = stewardSnapshot.plans
        .slice()
        .reverse()
        .find((plan) => plan.status === "done" && !isResolved(plan.id, "landed"));
      const cancelledPlan = stewardSnapshot.plans
        .slice()
        .reverse()
        .find((plan) => plan.status === "cancelled" && plan.hasMergeEvent && !isResolved(plan.id, "abandoned"));
      const seededPlan = donePlan ?? cancelledPlan;
      if (seededPlan) {
        if (!setStewardLastPlan(host.db, workspace.id, token, seededPlan.id, now)) return 0;
        lastPlanId = seededPlan.id;
      }
    }
  }

  const slotState = observeStewardPlan(stewardSnapshot, lastPlanId);
  const slotPlan =
    slotState.kind === "blocked" || (slotState.kind === "active" && !slotState.hasMultipleActivePlans)
      ? slotState.plan
      : null;
  if (slotPlan) {
    const progressAt = planProgressAt(stewardSnapshot, slotPlan);
    let lastProgressAt = state.lastProgressAt;
    if (state.lastProgressPlanId !== slotPlan.id || lastProgressAt === null) {
      lastProgressAt = now;
      setStewardProgressAt(host.db, workspace.id, token, slotPlan.id, now, now);
    } else if (progressAt > lastProgressAt) {
      lastProgressAt = progressAt;
      setStewardProgressAt(host.db, workspace.id, token, slotPlan.id, progressAt, now);
    }
    if (now - lastProgressAt >= STEWARD_STALL_MS) {
      const lastEvent = lastPlanEvent(host.db, slotPlan.id);
      recordDecision(
        host.db,
        workspace.id,
        token,
        decisionInput("stalled", {
          observedPlanId: slotPlan.id,
          observedStatus: slotPlan.status,
          reason: `no step or run change for ${Math.round(STEWARD_STALL_MS / 60_000)} minutes; last event ${
            lastEvent?.event ?? "none"
          }; commit ${lastEvent?.commitSha ?? "none"}`,
        }),
        now,
      );
      return 0;
    }
  }

  if (slotState.kind === "active") {
    if (slotState.hasMultipleActivePlans) {
      const activePlans = competingStewardPlans(stewardSnapshot);
      const keptPlan = activePlans[0];
      if (!keptPlan) return 0;
      // A graph workspace keeps disjoint actives; when nothing overlaps there
      // is no anomaly and no decision to record.
      const blockTargets = conflictingActivePlans(host.db, activePlans);
      if (blockTargets.length === 0) return 0;
      const blockedPlanList: string[] = [];
      for (const plan of blockTargets) {
        if (!transition(host.db, "plans", plan.id, ["active"], "blocked", {}, now)) continue;
        audit(
          host.db,
          now,
          owner,
          "plan.blocked",
          "plan",
          plan.id,
          { status: "active" },
          {
            status: "blocked",
            owner: keptPlan.id,
            reason: "another active plan holds a claim or the serial slot",
          },
        );
        blockedPlanList.push(plan.id);
      }
      // The blocked plan cannot be the Steward's slot, or every later tick would
      // wait on the plan it just stopped. The kept plan takes the slot now.
      if (lastPlanId && lastPlanId !== keptPlan.id && blockedPlanList.includes(lastPlanId)) {
        if (!clearStewardLastPlan(host.db, workspace.id, token, now)) return 0;
      }
      recordDecision(
        host.db,
        workspace.id,
        token,
        decisionInput("multiple_active", {
          observedPlanId: keptPlan.id,
          observedStatus: keptPlan.status,
          reason: `${activePlans.length} active plans in the workspace; kept ${keptPlan.id}; blocked ${
            blockedPlanList.join(", ") || "none"
          }`,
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
      landedCheck = await isPlanLanded(host.db, ports ?? landedPorts(root), slotState.plan.id, mainBranch(root));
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
      const failures = increaseFailureCount(host, stewardSnapshot, workspace.id, token, now);
      recordCircuitOpenIfNeeded(host, workspace.id, token, failures, now);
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
      const failures = increaseFailureCount(host, stewardSnapshot, workspace.id, token, now);
      recordCircuitOpenIfNeeded(host, workspace.id, token, failures, now);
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

  const selectedSessionId = planSessionId(host.db, selectionDecision.planId);
  // Dispatch refuses when the selected session is leased by another driver, so
  // the Steward waits for the same condition instead of handing off into it.
  const hasForeignSessionLease = stewardSnapshot.leases.some(
    (lease) => lease.sessionId === selectedSessionId && lease.ownerId !== owner,
  );
  if (stewardSnapshot.runs.length > 0 || hasForeignSessionLease || isSessionBusy(host.db, selectionDecision.planId)) {
    recordDecision(
      host.db,
      workspace.id,
      token,
      decisionInput("waiting_for_capacity", {
        chosenPlanId: selectionDecision.planId,
        reason: "a run is queued or running, a workspace lease is held, or the plan session is busy",
      }),
      now,
    );
    return 0;
  }

  const handoffInput = handoffDecisionInput(selectionDecision.planId);
  const handoffCheck = preflightHandoff(host.db, workspace.id, token, handoffInput, now);
  if (handoffCheck.kind === "stale" || handoffCheck.kind === "already_done") return 0;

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
    recordDecision(host.db, workspace.id, token, handoffInput, now);
    setStewardFailureCount(host.db, workspace.id, token, 0, now);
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
    const failures = increaseFailureCount(host, stewardSnapshot, workspace.id, token, now);
    recordCircuitOpenIfNeeded(host, workspace.id, token, failures, now);
    return 0;
  }
}
