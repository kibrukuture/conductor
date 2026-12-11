import { GitHubPullRequestPort, GitPlanRepo } from "#src/capabilities/truth/adapters/plan-pr.ts";
import { git } from "#src/capabilities/truth/application/plan-branch.ts";
import type { FinishPorts, FinishPullRequestPort, OpenPullRequest } from "#src/capabilities/truth/domain/finish.ts";
import { ConductorError } from "#src/shared/core.ts";

/** Used only when the machine has no git identity, so a commit never fails on it. */
const FALLBACK_IDENTITY_ARGS = ["-c", "user.name=Conductor", "-c", "user.email=conductor@localhost"] as const;

export function commitIdentityArgs(root: string): readonly string[] {
  return git(root, ["config", "user.email"]).stdout ? [] : FALLBACK_IDENTITY_ARGS;
}

export function hasOrigin(root: string): boolean {
  return git(root, ["remote", "get-url", "origin"]).code === 0;
}

/**
 * The ports a plan finishes through. A project with a remote goes through a
 * pull request; a project that lives only on this machine is merged locally.
 */
export function finishPortsFor(root: string): FinishPorts {
  return hasOrigin(root)
    ? { port: new GitHubPullRequestPort(root), repo: new GitPlanRepo(root) }
    : { port: new LocalMergePort(root), repo: new LocalPlanRepo(root) };
}

/** The repository without a remote: the local main branch is the base of record. */
export class LocalPlanRepo extends GitPlanRepo {
  override fetch(): void {
    // Nothing to fetch from.
  }

  override pushBranch(): void {
    // Nothing to push to; the branch is already where it is merged.
  }

  override originBranchExists(): boolean {
    return false;
  }

  override isAncestor(commit: string, base: string): boolean {
    return super.isAncestor(commit, base.replace(/^origin\//, "refs/heads/"));
  }

  override syncBase(): void {
    // The merge moved the local base itself.
  }
}

/** Merges a finished plan into the local main branch, with no pull request. */
export class LocalMergePort implements FinishPullRequestPort {
  private readonly root: string;
  private mergeInput: { readonly branch: string; readonly base: string; readonly title: string } | null = null;

  constructor(root: string) {
    this.root = root;
  }

  openOrFind(input: {
    readonly branch: string;
    readonly base: string;
    readonly headSha: string;
    readonly title: string;
  }): Promise<OpenPullRequest> {
    this.mergeInput = input;
    return Promise.resolve({ number: 0, headSha: input.headSha, url: "" });
  }

  /** Conductor's final check already passed; there is no other gate here. */
  gateState(): Promise<"success"> {
    return Promise.resolve("success");
  }

  /**
   * Builds the merge commit without touching the checkout, then moves the base
   * to it. When the base is checked out, git refuses the move if it would
   * overwrite uncommitted work, and the finish is tried again later.
   */
  merge(_prNumber: number, headSha: string): Promise<string> {
    const input = this.mergeInput;
    if (!input) return Promise.reject(new ConductorError("internal", "nothing was opened to merge"));
    const baseHead = this.must(["rev-parse", "--verify", `refs/heads/${input.base}`]);
    const tree = this.must(["merge-tree", "--write-tree", baseHead, headSha]);
    const message = `${input.title}\n\nMerges ${input.branch}`;
    const mergeCommit = this.must([
      ...commitIdentityArgs(this.root),
      ...["commit-tree", tree, "-p", baseHead, "-p", headSha, "-m", message],
    ]);
    const isBaseCheckedOut = git(this.root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).stdout === input.base;
    if (isBaseCheckedOut) this.must(["merge", "--ff-only", mergeCommit]);
    else this.must(["update-ref", `refs/heads/${input.base}`, mergeCommit, baseHead]);
    return Promise.resolve(mergeCommit);
  }

  deleteBranch(): Promise<void> {
    // There is no remote branch; finish deletes the local one.
    return Promise.resolve();
  }

  private must(args: readonly string[]): string {
    const run = git(this.root, args);
    if (run.code !== 0) {
      throw new ConductorError("internal", `cannot merge locally: git ${args[0]}: ${run.stderr || run.stdout}`);
    }
    return run.stdout;
  }
}
