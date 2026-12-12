import type { Database } from "bun:sqlite";
import { appendTruthEvent, mainBranch } from "#src/capabilities/truth/index.ts";
import { audit } from "#src/engine/domain.ts";
import { row as rowOf } from "#src/shared/core.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";

/**
 * A merged branch is deleted only after its head is proved to be an ancestor of
 * the base. The audit row keeps the branch, head and merge commit, and the
 * optional tag anchors the merge. An unmerged branch, a checked-out branch and
 * a branch with an active run are kept with a named reason.
 */

export type BranchCleanupFailure = "base" | "missing" | "worktree" | "active_run" | "unmerged" | "remote";

export interface BranchCleanupRequest {
  readonly db: Database;
  readonly root: string;
  readonly branch: string;
  readonly baseRef?: string | undefined;
  readonly remote?: string | undefined;
  readonly planId?: string | null | undefined;
  readonly tag?: string | null | undefined;
  readonly actor?: string | undefined;
  readonly now: number;
}

export type BranchCleanupOutcome =
  | {
      readonly deleted: true;
      readonly branch: string;
      readonly headCommit: string;
      readonly mergeCommit: string;
      readonly tag: string | null;
    }
  | { readonly deleted: false; readonly kind: BranchCleanupFailure; readonly reason: string };

interface GitRun {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function git(root: string, args: readonly string[]): GitRun {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, stdout: run.stdout.toString().trim(), stderr: run.stderr.toString().trim() };
}

function failure(kind: BranchCleanupFailure, reason: string): BranchCleanupOutcome {
  return { deleted: false, kind, reason };
}

function activeRun(db: Database, planId: string | null | undefined): boolean {
  if (!planId) return false;
  const runRow = checkedRow(
    idRowSchema,
    db
      .query(
        `SELECT r.id FROM runs r JOIN steps s ON s.id = r.step_id
         WHERE s.plan_id = ? AND r.status IN ('running','uncertain') LIMIT 1`,
      )
      .get(planId),
  );
  return runRow !== null;
}

function checkedOut(root: string, branch: string): boolean {
  const list = git(root, ["worktree", "list", "--porcelain"]);
  if (list.code !== 0) return false;
  return list.stdout.split("\n").some((line) => line.trim() === `branch refs/heads/${branch}`);
}

export function cleanupBranch(request: BranchCleanupRequest): BranchCleanupOutcome {
  const baseRef = request.baseRef ?? mainBranch(request.root);
  const remoteName = request.remote ?? "origin";
  if (request.branch === baseRef || request.branch === "master" || request.branch === "main") {
    return failure("base", `${request.branch} is the base branch and is never deleted`);
  }
  const head = git(request.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${request.branch}`]);
  if (head.code !== 0 || !head.stdout) return failure("missing", `branch ${request.branch} does not exist`);
  const headCommit = head.stdout;
  if (checkedOut(request.root, request.branch)) {
    return failure("worktree", `branch ${request.branch} is checked out in a worktree`);
  }
  if (activeRun(request.db, request.planId)) {
    return failure("active_run", `plan ${request.planId ?? ""} still has an active run`);
  }

  const ancestorRun = git(request.root, ["merge-base", "--is-ancestor", headCommit, baseRef]);
  if (ancestorRun.code !== 0) {
    audit(request.db, request.now, request.actor ?? "system", "branch.kept", "branch", request.branch, undefined, {
      branch: request.branch,
      headCommit,
      reason: "head is not an ancestor of the base",
      planId: request.planId ?? null,
    });
    return failure("unmerged", `${headCommit} is not an ancestor of ${baseRef}; the branch stays`);
  }

  const path = git(request.root, ["rev-list", "--ancestry-path", "--reverse", `${headCommit}..${baseRef}`]);
  const mergeCommit = path.code === 0 && path.stdout ? (path.stdout.split("\n")[0] ?? headCommit) : headCommit;
  const tag = request.tag ?? null;
  if (tag) {
    const exists = git(request.root, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]);
    if (exists.code !== 0) git(request.root, ["tag", tag, mergeCommit]);
  }

  audit(request.db, request.now, request.actor ?? "system", "branch.deleted", "branch", request.branch, undefined, {
    branch: request.branch,
    headCommit,
    mergeCommit,
    tag,
    baseRef,
    planId: request.planId ?? null,
  });

  const remoteRun = git(request.root, ["push", remoteName, "--delete", request.branch]);
  if (remoteRun.code !== 0) {
    const remainingRun = git(request.root, ["ls-remote", "--heads", remoteName, request.branch]);
    if (remainingRun.code !== 0 || remainingRun.stdout.length > 0) {
      return failure("remote", `cannot delete ${remoteName}/${request.branch}`);
    }
  }
  const localRun = git(request.root, ["branch", "-D", request.branch]);
  if (localRun.code !== 0) return failure("missing", `cannot delete ${request.branch}: ${localRun.stderr}`);

  appendTruthEvent(request.db, {
    stepId: null,
    runId: null,
    event: "plan.branch_deleted",
    commitSha: headCommit,
    payload: { branch: request.branch, headCommit, mergeCommit, tag, baseRef, planId: request.planId ?? null },
    now: request.now,
  });
  return { deleted: true, branch: request.branch, headCommit, mergeCommit, tag };
}
