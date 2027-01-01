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

/**
 * What work is compared with: where its branch began, so that nothing goes missing on the way, and the
 * commit before it, so that what the branch itself has proven counts as well.
 */
function startsOf(root: string, names: readonly string[]): readonly string[] {
  const commits = names.map((name) => gitText(root, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]));
  return [...new Set(commits.filter((commit) => commit !== null))];
}

export function startsOfFolder(root: string): readonly string[] {
  return startsOf(root, ["HEAD", leftMainAt(root, "HEAD") ?? "HEAD"]);
}

export function startsOfCommit(root: string, ref: string): readonly string[] {
  const [commit] = startsOf(root, [ref]);
  return startsOf(root, [`${ref}~1`, leftMainAt(root, ref) ?? ref]).filter((start) => start !== commit);
}
