import { planBranch } from "#src/capabilities/truth/application/commit-graph.ts";
import {
  branchCommit,
  git,
  mainBranch,
  type PlanBranchEnsureRequest,
  type PlanBranchState,
  planRow,
  resolveBase,
} from "#src/capabilities/truth/application/plan-branch.ts";
import { appendTruthEvent } from "#src/capabilities/truth/application/truth-log.ts";
import { ConductorError } from "#src/shared/core.ts";

/**
 * Records and, when the workspace is a repository with the base branch,
 * creates the plan branch `conductor/<planId>` from the project's main branch. A plan created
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

  const baseRef = request.baseRef ?? mainBranch(request.root);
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
