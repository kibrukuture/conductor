import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRuns } from "#src/capabilities/runs/index.ts";
import { makeCtx } from "#test/helpers.ts";

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-dispatch-base-"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

function mergeRepo(): string {
  const root = repo();
  git(root, ["checkout", "-q", "-b", "side"]);
  writeFileSync(join(root, "side.txt"), "side\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "side"]);
  git(root, ["checkout", "-q", "master"]);
  git(root, ["merge", "-q", "--no-ff", "side", "-m", "merge side"]);
  return root;
}

async function dispatchOne(root: string): Promise<{ base: string | null; worktree: string | null }> {
  const ctx = makeCtx({ root, attach: true });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "record the dispatch base",
    goal: "every attempt records the commit it started from",
    steps: [
      {
        key: "s1",
        title: "write a file",
        description: "write a file",
        acceptance: [{ kind: "command", command: "true" }],
      },
    ],
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  if (submitted.approval) await ctx.conductor.decide(submitted.approval.id, "approved", "tester");
  expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
  const runs = listRuns(ctx.db);
  expect(runs).toHaveLength(1);
  return { base: runs[0]?.base_commit ?? null, worktree: runs[0]?.worktree_path ?? null };
}

describe("dispatch records the attempt base", () => {
  test("a plain commit is written as the run base", async () => {
    const root = repo();
    const head = git(root, ["rev-parse", "HEAD"]);
    const recorded = await dispatchOne(root);
    expect(recorded.base).toBe(head);
    expect(recorded.worktree).toBeNull();
  });

  test("a merge commit is the run base, not its first parent", async () => {
    const root = mergeRepo();
    const head = git(root, ["rev-parse", "HEAD"]);
    const firstParent = git(root, ["rev-parse", "HEAD^1"]);
    expect(head).not.toBe(firstParent);
    const recorded = await dispatchOne(root);
    expect(recorded.base).toBe(head);
    expect(recorded.base).not.toBe(firstParent);
    expect(recorded.worktree).toBeNull();
  });
});
