import { getPlan, getPlanFinish } from "#src/capabilities/plans/index.ts";
import { commitIdentityArgs, git, mainBranch } from "#src/capabilities/truth/index.ts";
import { getTask } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import { ConductorError } from "#src/shared/core.ts";

/** Takes one finished order back with a commit of its own, so nothing is lost and it can be brought back. */
export function undoOrder(conductor: Conductor, taskId: string): string {
  const { db, workspaceRoot: root } = conductor;
  const plan = getPlan(db, getTask(db, taskId)?.plan_id ?? "");
  const mergeCommit = plan && getPlanFinish(db, plan.id)?.finish_merge_commit;
  if (!plan || !mergeCommit) throw new ConductorError("not_found", "no finished order to take back");
  const base = mainBranch(root);
  if (git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout !== base) {
    throw new ConductorError("conflict", `this folder is not on ${base}, so I left it as it is`);
  }
  if (git(root, ["merge-base", "--is-ancestor", mergeCommit, "HEAD"]).code !== 0) {
    throw new ConductorError("conflict", `"${plan.title}" is merged on GitHub but not in this folder yet`);
  }
  if (git(root, ["status", "--porcelain", "--untracked-files=no"]).stdout) {
    throw new ConductorError("conflict", "there are uncommitted changes here, so I left it as it is");
  }
  const message = `Undo: ${plan.title}`;
  if (git(root, ["log", "-1", "--format=%s"]).stdout === message) {
    throw new ConductorError("conflict", `"${plan.title}" is already taken back`);
  }
  const parentCount = git(root, ["rev-list", "--parents", "-n", "1", mergeCommit]).stdout.split(" ").length - 1;
  const parentArgs = parentCount > 1 ? ["-m", "1"] : [];
  const identityArgs = commitIdentityArgs(root);
  const revertRun = git(root, [...identityArgs, "revert", "--no-commit", ...parentArgs, mergeCommit]);
  if (revertRun.code !== 0) {
    git(root, ["reset", "-q", "--hard", "HEAD"]);
    throw new ConductorError(
      "conflict",
      `later work builds on "${plan.title}"; tell me what to remove and I build that`,
    );
  }
  const commit = git(root, [...identityArgs, "commit", "-q", "--no-verify", "-m", message]);
  if (commit.code !== 0) {
    git(root, ["reset", "-q", "--hard", "HEAD"]);
    throw new ConductorError("internal", "git could not save it, so nothing changed");
  }
  return plan.title;
}
