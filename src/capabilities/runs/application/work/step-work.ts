/**
 * The unfinished work of a step, kept between attempts. A run's worktree is
 * removed when its attempt ends; whatever the agent wrote there, committed or
 * not, is saved first as one commit under a ref only Conductor uses, so the
 * next attempt continues it instead of starting from nothing.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIT } from "#src/shared/git.ts";

/** What the next attempt's worktree starts from. */
export type StepWorkState = "none" | "applied" | "conflict";

const GIT_CONFIG_ARGS = [
  "-c",
  "user.name=Conductor",
  "-c",
  "user.email=conductor@localhost",
  "-c",
  "commit.gpgSign=false",
];

function gitText(cwd: string, args: readonly string[], env: Record<string, string> = {}): string | null {
  const run = Bun.spawnSync([...GIT, "-C", cwd, ...GIT_CONFIG_ARGS, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  return run.exitCode === 0 ? run.stdout.toString().trim() : null;
}

export function stepWorkRef(stepId: string): string {
  return `refs/conductor/work/${stepId.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
}

/**
 * The worktree's files as a tree. An index of its own is used: the worktree's
 * may be locked by a git command that was killed, or hold a half-done merge.
 */
function snapshotTree(worktree: string): string | null {
  const indexRoot = mkdtempSync(join(tmpdir(), "conductor-work-"));
  const env = { GIT_INDEX_FILE: join(indexRoot, "index") };
  try {
    if (gitText(worktree, ["read-tree", "HEAD"], env) === null) return null;
    // A file that cannot be read is left out; everything else is still saved.
    gitText(worktree, ["add", "-A", "--ignore-errors", "--", ".", ":(exclude).conductor"], env);
    return gitText(worktree, ["write-tree"], env);
  } finally {
    rmSync(indexRoot, { recursive: true, force: true });
  }
}

/** The worktree's files as a commit nothing points to, so they can be read and checked while the agent writes. */
export function snapshotCommit(worktree: string): string | null {
  const tree = snapshotTree(worktree);
  // A fixed date gives the same files the same commit.
  const timestamp = "2000-01-01T00:00:00Z";
  const env = { GIT_AUTHOR_DATE: timestamp, GIT_COMMITTER_DATE: timestamp };
  return tree && gitText(worktree, ["commit-tree", tree, "-p", "HEAD", "-m", "snapshot"], env);
}

/**
 * Saves the worktree as it stands. The saved commit's parent is where the work
 * left the plan branch, so applying it later replays only this step's change.
 * Returns false when git could not save it.
 */
export function saveStepWork(request: {
  readonly worktree: string;
  readonly stepId: string;
  readonly planBranch: string;
  readonly baseCommit: string | null;
}): boolean {
  const { worktree, stepId, planBranch, baseCommit } = request;
  const base = gitText(worktree, ["merge-base", "HEAD", `refs/heads/${planBranch}`]) ?? baseCommit;
  if (!base) return false;
  const tree = snapshotTree(worktree);
  if (!tree) return false;
  if (tree === gitText(worktree, ["rev-parse", `${base}^{tree}`])) {
    deleteStepWork(worktree, stepId);
    return true;
  }
  const commit = gitText(worktree, ["commit-tree", tree, "-p", base, "-m", `unfinished work of step ${stepId}`]);
  return commit !== null && gitText(worktree, ["update-ref", stepWorkRef(stepId), commit]) !== null;
}

/** Puts the saved work into a fresh worktree, uncommitted; a conflict leaves the worktree clean. */
export function applyStepWork(worktree: string, stepId: string): StepWorkState {
  const commit = gitText(worktree, ["rev-parse", "--verify", "--quiet", stepWorkRef(stepId)]);
  if (!commit) return "none";
  if (gitText(worktree, ["cherry-pick", "--no-commit", commit]) !== null) return "applied";
  gitText(worktree, ["reset", "--hard", "--quiet", "HEAD"]);
  return "conflict";
}

/** Forgets the saved work: the step is finished, or its work is now empty. */
export function deleteStepWork(root: string, stepId: string): void {
  gitText(root, ["update-ref", "-d", stepWorkRef(stepId)]);
}

/** The refs holding saved work in this repository. */
export function stepWorkRefs(root: string): string[] {
  return (gitText(root, ["for-each-ref", "--format=%(refname)", "refs/conductor/work/"]) ?? "")
    .split("\n")
    .filter((line) => line.length > 0);
}

/** What the agent is told about the work it finds, or does not find, in its folder. */
export function describeStepWork(state: StepWorkState, stepId: string): string {
  switch (state) {
    case "none":
      return "";
    case "applied":
      return "\nThe work of the previous attempt is already in this folder, uncommitted. Continue from it: fix what failed, do not start over.";
    case "conflict":
      return `\nThe plan branch moved on and the previous attempt's work no longer applies to it, so this folder starts from the branch. Redo the change here; the earlier version is in \`git show ${stepWorkRef(stepId)}\`.`;
  }
}
