import { gitText } from "#src/shared/git.ts";

/** The branch that counts: what the remote calls its own, else `main` or `master` here. */
export function mainBranchOf(root: string): string | null {
  const remote = gitText(root, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  const names = [remote, "origin/main", "origin/master", "main", "master"].filter((name) => name !== null);
  return names.find((name) => gitText(root, ["rev-parse", "--verify", "--quiet", name]) !== null) ?? null;
}

/** Where the work of `head` left the main branch. On the main branch itself that is `head`. */
function leftMainAt(root: string, head: string): string | null {
  const main = mainBranchOf(root);
  return main === null ? null : gitText(root, ["merge-base", main, head]);
}

/** What the folder is compared with: where its branch began, or the last commit when it is the main one. */
export function startOfFolder(root: string): string | null {
  return leftMainAt(root, "HEAD") ?? gitText(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
}

/** What a commit is compared with: where its branch began, or the commit before when it is on the main one. */
export function startOfCommit(root: string, ref: string): string | null {
  const commit = gitText(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  const start = leftMainAt(root, ref);
  if (start !== null && start !== commit) return start;
  return gitText(root, ["rev-parse", "--verify", "--quiet", `${ref}~1`]) ?? commit;
}
