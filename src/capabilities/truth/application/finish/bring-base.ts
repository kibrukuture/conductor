import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchCommit, commitIdentityArgs } from "#src/capabilities/truth/application/plan-branch.ts";
import type { BroughtBase } from "#src/capabilities/truth/domain/finish.ts";
import { ConductorError } from "#src/shared/core.ts";
import { GIT } from "#src/shared/git.ts";

const PATCH_CHARS = 60_000;

function run(root: string, args: readonly string[], env: Record<string, string> = {}, stdin?: string) {
  const outcome = Bun.spawnSync([...GIT, "-C", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: stdin === undefined ? "ignore" : Buffer.from(stdin),
    env: { ...process.env, ...env },
  });
  return { code: outcome.exitCode, text: outcome.stdout.toString(), error: outcome.stderr.toString().trim() };
}

function must(root: string, args: readonly string[], env?: Record<string, string>, stdin?: string): string {
  const outcome = run(root, args, env, stdin);
  if (outcome.code !== 0) throw new ConductorError("internal", `git ${args[0]} failed: ${outcome.error}`);
  return outcome.text;
}

/** The merged tree with main's version of every file both sides changed. */
function treeWithBaseVersion(root: string, tree: string, base: string, paths: readonly string[]): string {
  const folder = mkdtempSync(join(tmpdir(), "conductor-index-"));
  const env = { GIT_INDEX_FILE: join(folder, "index") };
  try {
    must(root, ["read-tree", tree], env);
    for (const path of paths) {
      must(root, ["update-index", "--force-remove", "--", path], env);
      const entry = must(root, ["ls-tree", "-z", "--full-tree", base, "--", path]);
      if (entry) must(root, ["update-index", "-z", "--index-info"], env, entry);
    }
    return must(root, ["write-tree"], env).trim();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Brings `baseCommit` into `branch`. The branch only ever gains a commit; nothing on it is lost. */
export function bringBase(root: string, branch: string, baseCommit: string, baseName: string): BroughtBase {
  const head = branchCommit(root, branch);
  if (!head) throw new ConductorError("not_found", `branch ${branch} does not exist`);
  if (run(root, ["merge-base", "--is-ancestor", baseCommit, head]).code === 0) return { kind: "current" };
  const merge = run(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", head, baseCommit]);
  if (merge.code !== 0 && merge.code !== 1) {
    throw new ConductorError("internal", `cannot bring ${baseName} into ${branch}: ${merge.error}`);
  }
  const [mergedTree = "", ...names] = merge.text.split("\0").filter(Boolean);
  const paths = merge.code === 1 ? [...new Set(names)] : [];
  const tree = paths.length > 0 ? treeWithBaseVersion(root, mergedTree, baseCommit, paths) : mergedTree;
  const message = `Bring ${baseName} into the plan`;
  const commit = must(root, [
    ...commitIdentityArgs(root),
    ...["commit-tree", tree, "-p", head, "-p", baseCommit, "-m", message],
  ]).trim();
  must(root, ["update-ref", `refs/heads/${branch}`, commit, head]);
  if (paths.length === 0) return { kind: "joined", head: commit, base: baseCommit };
  const origin = must(root, ["merge-base", head, baseCommit]).trim();
  const patch = must(root, ["diff", "--no-color", origin, head, "--", ...paths]);
  return { kind: "conflict", head: commit, base: baseCommit, paths, patch: patch.slice(0, PATCH_CHARS) };
}
