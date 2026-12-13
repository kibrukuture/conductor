import type { Database } from "bun:sqlite";
import { z } from "zod";
import { planBranch } from "#src/capabilities/truth/application/commit-graph.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { ConductorError } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";

const planBranchRowSchema = z.object({
  id: z.string(),
  status: z.string(),
  branch: z.string().nullable(),
  base_commit: z.string().nullable(),
});

type PlanBranchRow = z.infer<typeof planBranchRowSchema>;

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
  /** The branch a new plan branch starts from. The project's main branch by default. */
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

export function git(root: string, args: readonly string[]): GitRun {
  const run = Bun.spawnSync([...GIT, "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    code: run.exitCode,
    stdout: run.stdout.toString().trim(),
    stderr: run.stderr.toString().trim(),
  };
}

/** Used only when the machine has no git identity, so a commit never fails on it. */
const FALLBACK_IDENTITY_ARGS = ["-c", "user.name=Conductor", "-c", "user.email=conductor@localhost"] as const;

export function commitIdentityArgs(root: string): readonly string[] {
  return git(root, ["config", "user.email"]).stdout ? [] : FALLBACK_IDENTITY_ARGS;
}

/**
 * The project's main branch: the remote's default when there is one, then
 * `master` or `main`, then the branch checked out in a repository that uses
 * neither. Conductor drives projects it did not create, so the name is read
 * from the repository, never assumed.
 */
export function mainBranch(root: string): string {
  const remoteHead = git(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (remoteHead.code === 0 && remoteHead.stdout) return remoteHead.stdout.replace(/^origin\//, "");
  for (const name of ["master", "main"]) if (resolveBase(root, name)) return name;
  const checkedOut = git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout;
  return checkedOut && !checkedOut.startsWith("conductor/") ? checkedOut : "master";
}

/**
 * The base a plan branches from: origin/<base> when present, else local. Local
 * commits on top of origin/<base> count, so the owner's own work is included.
 */
export function resolveBase(root: string, baseRef: string): string {
  const remoteRef = git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseRef}`]);
  const localRef = git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${baseRef}`]);
  const local = localRef.code === 0 ? localRef.stdout : "";
  if (remoteRef.code !== 0 || !remoteRef.stdout) return local;
  const isLocalLatest = local && git(root, ["merge-base", "--is-ancestor", remoteRef.stdout, local]).code === 0;
  return isLocalLatest ? local : remoteRef.stdout;
}

export function planRow(db: Database, planId: string): PlanBranchRow {
  const planState = checkedRow(
    planBranchRowSchema,
    db.query("SELECT id, status, branch, base_commit FROM plans WHERE id = ?").get(planId),
  );
  if (!planState) throw new ConductorError("not_found", `plan ${planId}`);
  return planState;
}

export function branchCommit(root: string, branch: string): string | null {
  const run = git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  return run.code === 0 && run.stdout ? run.stdout : null;
}

function isAncestor(root: string, baseCommit: string, branch: string): boolean {
  return git(root, ["merge-base", "--is-ancestor", baseCommit, `refs/heads/${branch}`]).code === 0;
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

export type PlanBranchRefreshRequest = PlanBranchRequest;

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
  const baseRef = request.baseRef ?? mainBranch(request.root);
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
  const landedEvent = checkedRow(
    idRowSchema,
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
