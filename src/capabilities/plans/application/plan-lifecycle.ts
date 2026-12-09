import type { Database } from "bun:sqlite";
import { lintStepAcceptance } from "#src/agent/acceptance.ts";
import type { AcceptanceCriterion } from "#src/agent/verify.ts";
import type { createApproval } from "#src/capabilities/approvals/index.ts";
import { decideApproval, getApproval, listApprovals } from "#src/capabilities/approvals/index.ts";
import { ensureDogfoodEvidence } from "#src/capabilities/plans/application/dogfood-evidence.ts";
import { keptStepKeyList } from "#src/capabilities/plans/application/plan-version.ts";
import { ensureResearchEvidence } from "#src/capabilities/plans/application/research-evidence.ts";
import { ensureRecordingEvidence } from "#src/capabilities/plans/application/step-evidence.ts";
import { ensureVisualEvidence } from "#src/capabilities/plans/application/visual-evidence.ts";
import { preflightDispatch, recordDispatchBlocked } from "#src/capabilities/runs/index.ts";
import { appendTruthEvent, ensurePlanBranch, refreshPlanBranch } from "#src/capabilities/truth/index.ts";
import {
  activatePlan,
  audit,
  cancelPlan as cancelPlanRow,
  createPlan as createPlanRow,
  indexFor,
  pausePlan as pausePlanRow,
  recordClassification,
  refreshReadySteps,
  resumePlan as resumePlanRow,
  submitPlan as submitPlanRow,
  transition,
  unblockStep as unblockStepRow,
} from "#src/engine/domain.ts";
import type { ApprovalRow, PlanRow, StepInput, StepRow } from "#src/engine/rows.ts";
import { getPlan, getPlanSteps, getSession, validatePlanSteps } from "#src/engine/store.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import {
  ConductorError,
  hashString,
  isRecord,
  mustExist,
  parseJson,
  row as rowOf,
  rows as rowsOf,
  toJson,
  ulid,
} from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { includeRepoGate } from "#src/shared/gates.ts";
import type { Logger } from "#src/shared/logging.ts";

export const APPROACH_STEP_KEY = "__approach";
export const APPROACH_FILE = ".conductor/approach.md";

type ApprovalInput = Parameters<typeof createApproval>[1];

/** The engine state plan lifecycle calls read and the services they delegate to. */
export interface PlanLifecycleHost {
  readonly db: Database;
  readonly config: ConductorConfig;
  readonly now: number;
  readonly runtime: RuntimeAdapter;
  readonly logger: Logger;
  readonly ownerId?: string;
  readonly workspaceRoot?: string;
  isKilled?(): boolean;
  requestApproval(input: ApprovalInput): ApprovalRow;
  attachSession(sessionId: string, actor: string): void;
}

export function updatePlan(
  host: PlanLifecycleHost,
  planId: string,
  input: { title?: string | undefined; goal?: string | undefined; steps: StepInput[]; reason?: string | undefined },
  actor: string,
): PlanRow {
  const now = host.now;
  return tx(host.db, () => {
    const plan = getPlan(host.db, planId);
    if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
    const canRevisePlan =
      plan.status === "draft" ||
      plan.status === "awaiting_approval" ||
      plan.status === "active" ||
      plan.status === "blocked" ||
      plan.status === "paused";
    if (!canRevisePlan) {
      throw new ConductorError(
        "conflict",
        `plan ${planId} is ${plan.status}; only a draft, awaiting, active, blocked or paused plan can be updated`,
      );
    }
    const canUpdateVersion = plan.status === "active" || plan.status === "blocked" || plan.status === "paused";
    // A revision cancels prior-version blocked steps and can reopen a blocked
    // plan. That erases the blocker the Steward is waiting on, so it needs a
    // recorded reason. An already cancelled step is not a blocker and needs none.
    const blockedStepList = getPlanSteps(host.db, planId).filter((step) => step.status === "blocked");
    if (blockedStepList.length > 0 && (input.reason ?? "").trim() === "") {
      throw new ConductorError(
        "policy_denied",
        `plan ${planId} has blocked steps; record a reason or cancel the blocker before revising`,
        { blockedKeys: blockedStepList.map((step) => step.key) },
      );
    }
    const withEvidence = ensureRecordingEvidence(
      ensureDogfoodEvidence(
        ensureResearchEvidence(
          ensureVisualEvidence(input.steps, host.config.policy.requireVisualEvidence),
          host.config.policy.requireResearchEvidence,
        ),
        host.config.policy.requireDogfood,
      ),
      true,
    );
    // A done step is proved history: the new version may depend on its key but
    // never re-opens it, so the run binding and the truth chain stay intact.
    const versionRow = rowOf<{ diff_json: string | null }>(
      host.db.query("SELECT diff_json FROM plan_versions WHERE plan_id = ? AND version = ?").get(planId, plan.version),
    );
    const doneKeys = new Set([
      ...getPlanSteps(host.db, planId)
        .filter((step) => step.status === "done")
        .map((step) => step.key),
      ...keptStepKeyList(versionRow?.diff_json ?? null),
    ]);
    validatePlanSteps(withEvidence, doneKeys);
    if (canUpdateVersion && (withEvidence.length < 1 || withEvidence.length > 3)) {
      throw new ConductorError(
        "invalid_input",
        `a version slice carries one to three steps, received ${withEvidence.length}`,
      );
    }
    for (const step of withEvidence) {
      if (doneKeys.has(step.key)) {
        throw new ConductorError("invalid_input", `step ${step.key} is already done; a version cannot redefine it`);
      }
    }
    const version = plan.version + 1;
    host.db
      .query("UPDATE plans SET version = ?, title = ?, goal = ?, updated_at = ? WHERE id = ?")
      .run(version, input.title ?? plan.title, input.goal ?? plan.goal, now, planId);
    // A superseded version must not stay dispatchable: the current version is
    // the only authoritative step chain. Running steps finish first.
    host.db
      .query(
        "UPDATE steps SET status = 'cancelled', updated_at = ? WHERE plan_id = ? AND plan_version < ? AND status IN ('pending','ready','blocked','repairing')",
      )
      .run(now, planId, version);
    for (const step of withEvidence) {
      const stepId = ulid();
      host.db
        .query(
          `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json,
           status, priority, max_attempts, attempt_count, model, runtime, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?, ?)`,
        )
        .run(
          stepId,
          planId,
          version,
          step.key,
          step.title,
          step.description,
          toJson(step.acceptance ?? []),
          toJson(step.dependsOn ?? []),
          step.priority ?? 0,
          step.maxAttempts ?? 3,
          step.model ?? null,
          step.runtime ?? null,
          now,
          now,
        );
      indexFor(host.db, "step", stepId, `${step.title} ${step.description}`, now);
    }
    indexFor(host.db, "plan", planId, `${input.title ?? plan.title} ${input.goal ?? plan.goal}`, now);
    host.db
      .query(
        "INSERT INTO plan_versions (id, plan_id, version, diff_json, author, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        ulid(),
        planId,
        version,
        toJson({ ...input, steps: withEvidence, kept: [...doneKeys] }),
        actor,
        input.reason ?? "plan update",
        now,
        now,
      );
    refreshReadySteps(host.db, planId, now);
    if (plan.status === "blocked") {
      transition(host.db, "plans", planId, ["blocked"], "active", {}, now);
    }
    audit(host.db, now, actor, "plan.updated", "plan", planId, undefined, {
      version,
      reason: input.reason ?? null,
    });
    return mustExist(getPlan(host.db, planId), "row");
  });
}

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
      if (approvalPlan) {
        assertPriorPlansMerged(host, approval.plan_id, approvalPlan.session_id);
        assertNoOtherActivePlan(host.db, approval.plan_id, approvalPlan.session_id);
      }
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

export function createPlan(
  host: PlanLifecycleHost,
  input: {
    sessionId: string;
    title: string;
    goal: string;
    steps: StepInput[];
    finish?: { status?: string | undefined } | undefined;
    author?: string | undefined;
    finalCheck?: AcceptanceCriterion[] | undefined;
    requireApproach?: boolean | undefined;
  },
): PlanRow {
  const session = getSession(host.db, input.sessionId);
  if (!session) throw new ConductorError("not_found", `session ${input.sessionId}`);
  if (!session.attached_at || session.detached_at) {
    throw new ConductorError("policy_denied", "session is not attached; accept the plan approval first");
  }
  if (input.finish?.status !== undefined && input.finish.status !== "none") {
    throw new ConductorError(
      "invalid_input",
      `the finish is engine-owned; a planner may only declare status none, received ${input.finish.status}`,
    );
  }
  const withEvidence = ensureRecordingEvidence(
    ensureDogfoodEvidence(
      ensureResearchEvidence(
        ensureVisualEvidence(input.steps, host.config.policy.requireVisualEvidence),
        host.config.policy.requireResearchEvidence,
      ),
      host.config.policy.requireDogfood,
    ),
    true,
  );
  if (host.config.policy.requireStrongAcceptance) {
    for (const step of withEvidence) {
      const lint = lintStepAcceptance(
        { description: `${step.key} ${step.title} ${step.description}`, acceptance: step.acceptance },
        { requireNegative: true },
      );
      if (lint.level === "warn") {
        throw new ConductorError("invalid_input", `step ${step.key} has weak acceptance criteria`, lint.findings);
      }
    }
  }
  const requireApproach = input.requireApproach ?? host.config.policy.requireApproach;
  const steps: StepInput[] = requireApproach
    ? [
        {
          key: APPROACH_STEP_KEY,
          title: "Write the approach",
          description:
            "Before any code, write a short approach: what you will change, in what order, and how you will prove it. Write it to .conductor/approach.md. Do not modify source files in this step.",
          acceptance: [{ kind: "file", path: APPROACH_FILE, exists: true }],
        },
        ...withEvidence.map((step) => ({
          ...step,
          dependsOn: [...new Set([APPROACH_STEP_KEY, ...(step.dependsOn ?? [])])],
        })),
      ]
    : withEvidence;
  const finalCheck = includeRepoGate(input.finalCheck ?? [], host.config.policy.repoGateCommand);
  return tx(host.db, () => {
    const created = createPlanRow(host.db, {
      sessionId: input.sessionId,
      title: input.title,
      goal: input.goal,
      steps,
      finalCheck,
      author: input.author ?? "system",
      now: host.now,
    });
    attachPlanBranch(host, created.id);
    return mustExist(getPlan(host.db, created.id), "row");
  });
}

/**
 * Records `conductor/<planId>` from master before the plan can dispatch. A
 * workspace outside a repository records the name without a base; landing
 * refuses until the base exists. A repository that cannot place the plan on
 * master is refused here, before the plan can run.
 */
function attachPlanBranch(host: PlanLifecycleHost, planId: string): void {
  if (!host.workspaceRoot) return;
  const state = ensurePlanBranch({ db: host.db, root: host.workspaceRoot, planId, now: host.now });
  if (state.isRepo && (!state.branch || !state.baseCommit)) {
    throw new ConductorError(
      "policy_denied",
      `plan ${planId} needs branch ${state.branch} and a base from master in this repository`,
    );
  }
}

/**
 * Names the gate a freshly activated plan is waiting on. The runtime-busy
 * gate needs network I/O and is checked by dispatch itself; every local gate
 * (kill switch, session, lease, budget, concurrency) is checked here.
 */
function preflightPlan(host: PlanLifecycleHost, planId: string): void {
  const first = getPlanSteps(host.db, planId)
    .filter((step) => step.status === "ready" || step.status === "repairing")
    .sort((left, right) => right.priority - left.priority || left.created_at - right.created_at)[0];
  if (!first) return;
  const decision = preflightDispatch(
    {
      db: host.db,
      config: host.config,
      now: host.now,
      runtime: host.runtime,
      ...(host.ownerId === undefined ? {} : { ownerId: host.ownerId }),
      ...(host.workspaceRoot === undefined ? {} : { workspaceRoot: host.workspaceRoot }),
      killed: host.isKilled?.() ?? false,
    },
    first,
  );
  if (!decision.ok) recordDispatchBlocked(host.db, planId, decision, host.now, "plan.dispatch_blocked");
}

interface PriorPlan {
  readonly id: string;
  readonly branch: string;
  readonly has_merged: number;
  readonly has_abandoned: number;
}

function branchIsMerged(root: string | undefined, branch: string): boolean {
  if (!root) return false;
  const exists = Bun.spawnSync(["git", "-C", root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (exists.exitCode !== 0) return false;
  const ancestorRun = Bun.spawnSync(["git", "-C", root, "merge-base", "--is-ancestor", branch, "master"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return ancestorRun.exitCode === 0;
}

/**
 * Nothing starts while a prior plan in the same workspace has an unmerged
 * branch and was not explicitly abandoned. A recorded merge, or a branch that
 * is already an ancestor of master, is the only pass.
 */
function assertPriorPlansMerged(host: PlanLifecycleHost, planId: string, sessionId: string): void {
  const session = getSession(host.db, sessionId);
  if (!session) return;
  const priorPlans = rowsOf<PriorPlan>(
    host.db
      .query(
        `SELECT p.id, p.branch,
              EXISTS(SELECT 1 FROM truth_events e WHERE e.event = 'plan.merged'
                     AND json_extract(e.payload_json, '$.planId') = p.id) AS has_merged,
              EXISTS(SELECT 1 FROM truth_events e WHERE e.event = 'plan.abandoned'
                     AND json_extract(e.payload_json, '$.planId') = p.id) AS has_abandoned
       FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.id != ? AND p.branch IS NOT NULL
           AND p.base_commit IS NOT NULL
           AND p.status IN ('active','blocked','paused','done')`,
      )
      .all(session.workspace_id, planId),
  );
  for (const priorPlan of priorPlans) {
    if (priorPlan.has_merged === 1 || priorPlan.has_abandoned === 1) continue;
    if (branchIsMerged(host.workspaceRoot, priorPlan.branch)) continue;
    throw new ConductorError(
      "policy_denied",
      `plan ${priorPlan.id} has unmerged branch ${priorPlan.branch}; finish it or abandon it before starting another plan`,
    );
  }
}

/**
 * The workspace has one writer. A branch check is not enough because two plans
 * can have merged branches, so the active row itself is the owner. The racing
 * submit or resume is refused with the owner id instead of being forced.
 */
function assertNoOtherActivePlan(db: Database, planId: string, sessionId: string): void {
  const session = getSession(db, sessionId);
  if (!session) return;
  const owner = rowOf<{ id: string }>(
    db
      .query(
        `SELECT p.id FROM plans p JOIN sessions s ON s.id = p.session_id
         WHERE s.workspace_id = ? AND p.status = 'active' AND p.id != ?
         ORDER BY p.created_at ASC, p.id ASC LIMIT 1`,
      )
      .get(session.workspace_id, planId),
  );
  if (!owner) return;
  throw new ConductorError(
    "policy_denied",
    `plan ${owner.id} is already active in this workspace; finish, pause or cancel it before starting another`,
    { ownerPlanId: owner.id, planId },
  );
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
  assertNoOtherActivePlan(host.db, planId, draftPlan.session_id);
  assertPriorPlansMerged(host, planId, draftPlan.session_id);
  if (host.workspaceRoot) {
    refreshPlanBranch({ db: host.db, root: host.workspaceRoot, planId, now });
  }
  const plan = submitPlanRow(host.db, planId, now);
  // The campaign budget counts admissions, not drafts. The Steward and a manual
  // submit both pass through here, so this is the one place the count moves.
  const campaignRow = rowOf<{ campaign_id: string | null }>(
    host.db.query("SELECT campaign_id FROM plans WHERE id = ?").get(planId),
  );
  if (campaignRow?.campaign_id) {
    host.db
      .query("UPDATE campaigns SET plan_count = plan_count + 1, updated_at = ? WHERE id = ?")
      .run(now, campaignRow.campaign_id);
  }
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
  if (plan.status === "paused") assertNoOtherActivePlan(host.db, planId, plan.session_id);
  return resumePlanRow(host.db, planId, host.now);
}

export function cancelPlan(host: PlanLifecycleHost, planId: string, reason?: string): PlanRow {
  return cancelPlanRow(host.db, planId, host.now, reason);
}

export function unblockStep(host: PlanLifecycleHost, stepId: string): StepRow {
  return unblockStepRow(host.db, stepId, host.now);
}
