import type { Database } from "bun:sqlite";
import { planBranch } from "#src/capabilities/truth/application/commit-graph.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { ConductorError, row as rowOf } from "#src/shared/core.ts";

interface PlanBranchRow {
  readonly id: string;
  readonly status: string;
  readonly branch: string | null;
  readonly base_commit: string | null;
}

export interface PlanBranchRecord {
  readonly planId: string;
  readonly branch: string;
  readonly baseCommit: string;
}

export interface PlanBranchRequest {
  readonly db: Database;
  readonly root: string;
  readonly planId: string;
  readonly now: number;
  /** The branch a new plan branch starts from. `master` by default. */
  readonly baseRef?: string;
}

export interface PlanBranchDeleteRequest {
  readonly db: Database;
  readonly root: string;
  readonly planId: string;
  readonly now: number;
}

export interface PlanBranchEnsureRequest extends PlanBranchRequest {
  /** Adopt an existing branch only when it descends from the base. */
  readonly adoptExisting?: boolean | undefined;
}

export interface PlanBranchState {
  readonly planId: string;
  readonly branch: string;
  readonly baseCommit: string | null;
  readonly isRepo: boolean;
}

interface GitRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function git(root: string, args: readonly string[]): GitRun {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    code: run.exitCode,
    stdout: run.stdout.toString().trim(),
    stderr: run.stderr.toString().trim(),
  };
}

/** The base a plan branches from: origin/<base> when present, else local. */
function resolveBase(root: string, baseRef: string): string {
  const remoteRef = git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseRef}`]);
  if (remoteRef.code === 0 && remoteRef.stdout) return remoteRef.stdout;
  const local = git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${baseRef}`]);
  return local.code === 0 ? local.stdout : "";
}

function planRow(db: Database, planId: string): PlanBranchRow {
  const planState = rowOf<PlanBranchRow>(
    db.query("SELECT id, status, branch, base_commit FROM plans WHERE id = ?").get(planId),
  );
  if (!planState) throw new ConductorError("not_found", `plan ${planId}`);
  return planState;
}

function branchCommit(root: string, branch: string): string | null {
  const run = git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  return run.code === 0 && run.stdout ? run.stdout : null;
}

function isAncestor(root: string, baseCommit: string, branch: string): boolean {
  return git(root, ["merge-base", "--is-ancestor", baseCommit, `refs/heads/${branch}`]).code === 0;
}

/**
 * Creates the plan's one branch from the current master and records its base.
 * A plan that already has a branch, or a branch name already present in the
 * repository, is a duplicate and is refused.
 */
export function createPlanBranch(request: PlanBranchRequest): PlanBranchRecord {
  const plan = planRow(request.db, request.planId);
  if (plan.status === "done" || plan.status === "cancelled") {
    throw new ConductorError("conflict", `plan ${request.planId} is ${plan.status} and takes no branch`);
  }
  if (plan.branch) {
    throw new ConductorError("conflict", `plan ${request.planId} already has branch ${plan.branch}`);
  }
  const branchRef = planBranch(request.planId);
  const isExisting = branchCommit(request.root, branchRef);
  if (isExisting) {
    throw new ConductorError("conflict", `branch ${branchRef} already exists at ${isExisting}`);
  }

  const baseRef = request.baseRef ?? "master";
  const baseCommit = resolveBase(request.root, baseRef);
  if (!baseCommit) throw new ConductorError("invalid_input", `cannot resolve base branch ${baseRef}`);

  const created = git(request.root, ["branch", branchRef, baseCommit]);
  if (created.code !== 0) {
    throw new ConductorError("internal", `git could not create ${branchRef}: ${created.stderr}`);
  }
  const recorded = request.db
    .query("UPDATE plans SET branch = ?, base_commit = ?, updated_at = ? WHERE id = ? AND branch IS NULL")
    .run(branchRef, baseCommit, request.now, request.planId).changes;
  if (recorded !== 1) {
    git(request.root, ["update-ref", "-d", `refs/heads/${branchRef}`, baseCommit]);
    throw new ConductorError("conflict", `plan ${request.planId} recorded a branch while activation ran`);
  }

  appendTruthEvent(request.db, {
    stepId: null,
    runId: null,
    event: "plan.branch_created",
    commitSha: baseCommit,
    payload: { planId: request.planId, branch: branchRef, base: baseRef, baseCommit },
    now: request.now,
  });
  return { planId: request.planId, branch: branchRef, baseCommit };
}

/**
 * Records and, when the workspace is a repository with the base branch,
 * creates the plan branch `conductor/<planId>` from master. A plan created
 * outside a repository (a planning-only workspace) still records its branch
 * name; landing later refuses until the recorded base exists.
 */
export function ensurePlanBranch(request: PlanBranchEnsureRequest): PlanBranchState {
  const planId = request.planId;
  const plan = planRow(request.db, planId);
  const expectedBranchName = planBranch(planId);
  if (plan.branch && plan.branch !== expectedBranchName) {
    throw new ConductorError("conflict", `plan ${planId} recorded foreign branch ${plan.branch}`);
  }
  const branchRef = plan.branch ?? expectedBranchName;
  if (!plan.branch) {
    request.db
      .query("UPDATE plans SET branch = ?, updated_at = ? WHERE id = ? AND branch IS NULL")
      .run(branchRef, request.now, planId);
  }
  const isRepo = git(request.root, ["rev-parse", "--is-inside-work-tree"]).stdout === "true";
  if (plan.status === "done" || plan.status === "cancelled") {
    return { planId, branch: branchRef, baseCommit: plan.base_commit, isRepo };
  }
  if (!isRepo || plan.base_commit) return { planId, branch: branchRef, baseCommit: plan.base_commit, isRepo };

  const baseRef = request.baseRef ?? "master";
  const baseCommit = resolveBase(request.root, baseRef);
  if (!baseCommit) return { planId, branch: branchRef, baseCommit: null, isRepo };

  const existing = branchCommit(request.root, branchRef);
  let planBase = baseCommit;
  if (existing) {
    if (!request.adoptExisting) {
      throw new ConductorError("conflict", `branch ${branchRef} already exists at ${existing}`);
    }
    const mergeBase = git(request.root, ["merge-base", baseCommit, branchRef]);
    if (mergeBase.code !== 0 || !mergeBase.stdout) {
      throw new ConductorError("conflict", `branch ${branchRef} does not descend from ${baseRef}`);
    }
    planBase = mergeBase.stdout;
  } else {
    const created = git(request.root, ["branch", branchRef, baseCommit]);
    if (created.code !== 0) {
      throw new ConductorError("internal", `git could not create ${branchRef}: ${created.stderr}`);
    }
  }

  const recorded = request.db
    .query("UPDATE plans SET branch = ?, base_commit = ?, updated_at = ? WHERE id = ? AND base_commit IS NULL")
    .run(branchRef, planBase, request.now, planId).changes;
  if (recorded !== 1) {
    if (!existing) git(request.root, ["update-ref", "-d", `refs/heads/${branchRef}`, baseCommit]);
    throw new ConductorError("conflict", `plan ${planId} recorded a branch while activation ran`);
  }
  appendTruthEvent(request.db, {
    stepId: null,
    runId: null,
    event: "plan.branch_created",
    commitSha: baseCommit,
    payload: { planId, branch: branchRef, base: baseRef, baseCommit, adopted: existing !== null },
    now: request.now,
  });
  return { planId, branch: branchRef, baseCommit, isRepo };
}

/**
 * Verifies the branch is the one the plan recorded and still descends from its
 * recorded base. A branch created from another base is foreign and is refused.
 */
export function checkPlanBranch(request: PlanBranchRequest): PlanBranchRecord {
  const plan = planRow(request.db, request.planId);
  if (!plan.branch || !plan.base_commit) {
    throw new ConductorError("conflict", `plan ${request.planId} has no recorded branch and base`);
  }
  const expected = planBranch(request.planId);
  if (plan.branch !== expected) {
    throw new ConductorError("conflict", `plan ${request.planId} recorded foreign branch ${plan.branch}`);
  }
  const headCommit = branchCommit(request.root, plan.branch);
  if (!headCommit) throw new ConductorError("conflict", `branch ${plan.branch} is missing`);
  if (!isAncestor(request.root, plan.base_commit, plan.branch)) {
    throw new ConductorError(
      "conflict",
      `branch ${plan.branch} does not descend from its recorded base ${plan.base_commit}`,
    );
  }
  return { planId: request.planId, branch: plan.branch, baseCommit: plan.base_commit };
}

export interface PlanBranchRefreshRequest extends PlanBranchRequest {
  /** The branch to refresh onto. `master` by default. */
  readonly baseRef?: string | undefined;
}

export interface PlanBranchRefreshResult {
  readonly planId: string;
  readonly branch: string | null;
  readonly previousBase: string | null;
  readonly baseCommit: string | null;
  readonly moved: boolean;
}

/**
 * Moves a draft branch to the current base when it has no commits of its own.
 * A branch with work is not a draft; it is refused, never rebased or reset.
 * The ref update is a compare-and-swap on the old head, so a branch that moved
 * while the check ran is refused instead of overwritten.
 */
export function refreshPlanBranch(request: PlanBranchRefreshRequest): PlanBranchRefreshResult {
  const plan = planRow(request.db, request.planId);
  if (plan.status === "done" || plan.status === "cancelled" || !plan.branch || !plan.base_commit) {
    return {
      planId: request.planId,
      branch: plan.branch,
      previousBase: plan.base_commit,
      baseCommit: plan.base_commit,
      moved: false,
    };
  }
  const isRepo = git(request.root, ["rev-parse", "--is-inside-work-tree"]).stdout === "true";
  if (!isRepo) {
    return {
      planId: request.planId,
      branch: plan.branch,
      previousBase: plan.base_commit,
      baseCommit: plan.base_commit,
      moved: false,
    };
  }
  const baseRef = request.baseRef ?? "master";
  const target = resolveBase(request.root, baseRef);
  if (!target) throw new ConductorError("invalid_input", `cannot resolve base branch ${baseRef}`);
  const branchRef = plan.branch;
  const head = branchCommit(request.root, branchRef);
  if (!head) throw new ConductorError("conflict", `branch ${branchRef} is missing`);

  if (head === target) {
    if (plan.base_commit !== target) {
      request.db
        .query("UPDATE plans SET base_commit = ?, updated_at = ? WHERE id = ? AND branch = ? AND base_commit = ?")
        .run(target, request.now, request.planId, branchRef, plan.base_commit);
    }
    return {
      planId: request.planId,
      branch: branchRef,
      previousBase: plan.base_commit,
      baseCommit: target,
      moved: false,
    };
  }

  const isBaseBeforeHead = isAncestor(request.root, plan.base_commit, branchRef);
  const isHeadBeforeBase = git(request.root, ["merge-base", "--is-ancestor", head, plan.base_commit]).code === 0;
  if (head !== plan.base_commit && (isBaseBeforeHead || !isHeadBeforeBase)) {
    throw new ConductorError(
      "policy_denied",
      `branch ${branchRef} has commits beyond ${plan.base_commit}; refusing to move it to ${baseRef}`,
    );
  }

  const movedRef = git(request.root, ["update-ref", `refs/heads/${branchRef}`, target, head]);
  if (movedRef.code !== 0) {
    throw new ConductorError("conflict", `branch ${branchRef} moved during refresh: ${movedRef.stderr}`);
  }
  const recorded = request.db
    .query("UPDATE plans SET base_commit = ?, updated_at = ? WHERE id = ? AND branch = ? AND base_commit = ?")
    .run(target, request.now, request.planId, branchRef, plan.base_commit).changes;
  if (recorded !== 1) {
    git(request.root, ["update-ref", `refs/heads/${branchRef}`, head, target]);
    throw new ConductorError("conflict", `plan ${request.planId} changed base while refresh ran`);
  }
  appendTruthEvent(request.db, {
    stepId: null,
    runId: null,
    event: "plan.branch_refreshed",
    commitSha: target,
    payload: {
      planId: request.planId,
      branch: branchRef,
      base: baseRef,
      previousBase: plan.base_commit,
      baseCommit: target,
    },
    now: request.now,
  });
  return {
    planId: request.planId,
    branch: branchRef,
    previousBase: plan.base_commit,
    baseCommit: target,
    moved: true,
  };
}

function hasLandedEvent(db: Database, planId: string): boolean {
  const landedEvent = rowOf<{ id: string }>(
    db
      .query(
        `SELECT id FROM truth_events
         WHERE event = 'plan.landed' AND json_extract(payload_json, '$.planId') = ?
         LIMIT 1`,
      )
      .get(planId),
  );
  return landedEvent !== null;
}

/**
 * Deletes the branch only after `plan.landed`, and only the branch the plan
 * recorded. The ref compare-and-swap refuses a branch that moved meanwhile.
 */
export function deletePlanBranch(request: PlanBranchDeleteRequest): boolean {
  const plan = planRow(request.db, request.planId);
  if (!plan.branch) return false;
  if (!hasLandedEvent(request.db, request.planId)) {
    throw new ConductorError("policy_denied", `plan ${request.planId} has not landed; its branch stays`);
  }
  const headCommit = branchCommit(request.root, plan.branch);
  if (!headCommit) {
    request.db
      .query("UPDATE plans SET branch = NULL, updated_at = ? WHERE id = ? AND branch = ?")
      .run(request.now, request.planId, plan.branch);
    return false;
  }
  const deleteRun = git(request.root, ["update-ref", "-d", `refs/heads/${plan.branch}`, headCommit]);
  if (deleteRun.code !== 0) {
    throw new ConductorError("conflict", `branch ${plan.branch} moved during the landing delete: ${deleteRun.stderr}`);
  }
  request.db
    .query("UPDATE plans SET branch = NULL, updated_at = ? WHERE id = ? AND branch = ?")
    .run(request.now, request.planId, plan.branch);
  appendTruthEvent(request.db, {
    stepId: null,
    runId: null,
    event: "plan.branch_deleted",
    commitSha: headCommit,
    payload: { planId: request.planId, branch: plan.branch },
    now: request.now,
  });
  return true;
}

/** Reads the recorded branch without touching git. */
export function readPlanBranch(db: Database, planId: string): PlanBranchRecord | null {
  const plan = planRow(db, planId);
  if (!plan.branch || !plan.base_commit) return null;
  return { planId, branch: plan.branch, baseCommit: plan.base_commit };
}
