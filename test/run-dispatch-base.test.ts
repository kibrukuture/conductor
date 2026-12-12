import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { listRuns, recordRunBinding } from "#src/capabilities/runs/index.ts";
import { mustExist } from "#src/shared/core.ts";
import { checkedRow } from "#src/shared/schema.ts";
import { isInside, worktreesDir } from "#src/shared/state-dir.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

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
  writeFileSync(join(root, ".gitignore"), ".conductor/\n");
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

/** A merge commit whose first-parent diff carries a gate file, like the bug. */
function gateMergeRepo(): { root: string; mergeHead: string; firstParent: string } {
  const root = repo();
  const firstParent = git(root, ["rev-parse", "HEAD"]);
  git(root, ["checkout", "-q", "-b", "side"]);
  mkdirSync(join(root, ".github/workflows"), { recursive: true });
  writeFileSync(join(root, ".github/workflows/ci.yml"), "name: ci\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "add ci"]);
  git(root, ["checkout", "-q", "master"]);
  git(root, ["merge", "-q", "--no-ff", "side", "-m", "merge side"]);
  return { root, mergeHead: git(root, ["rev-parse", "HEAD"]), firstParent };
}

const runBindingSchema = z.object({
  base_commit: z.string().nullable(),
  result_commit: z.string().nullable(),
  changed_paths_json: z.string().nullable(),
});

type RunBinding = z.infer<typeof runBindingSchema>;

function readBinding(db: Database, runId: string): RunBinding {
  return mustExist(
    checkedRow(
      runBindingSchema,
      db.query("SELECT base_commit, result_commit, changed_paths_json FROM runs WHERE id = ?").get(runId),
    ),
    "run",
  );
}

async function activeStep(root: string, key: string): Promise<ReturnType<typeof makeCtx>> {
  const ctx = makeCtx({ root, attach: true });
  const plan = ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "record the dispatch base",
    goal: "every attempt records the commit it started from",
    steps: [
      {
        key,
        title: "write a file",
        description: "write a file",
        acceptance: [{ kind: "command", command: "true" }],
      },
    ],
  });
  const submitted = ctx.conductor.submitPlan(plan.id);
  if (submitted.approval) await ctx.conductor.decide(submitted.approval.id, "approved", "tester");
  expect(await ctx.conductor.dispatchReadySteps()).toBe(1);
  return ctx;
}

async function dispatchOne(
  root: string,
): Promise<{ base: string | null; worktree: string | null; kind: string | null }> {
  const ctx = await activeStep(root, "s1");
  const runs = listRuns(ctx.db);
  expect(runs).toHaveLength(1);
  const run = mustExist(runs[0], "run");
  const kind = mustExist(
    checkedRow(
      z.object({ base_kind: z.string().nullable() }),
      ctx.db.query("SELECT base_kind FROM runs WHERE id = ?").get(run.id),
    ),
    "run",
  ).base_kind;
  return { base: run.base_commit, worktree: run.worktree_path, kind };
}

describe("dispatch records the attempt base", () => {
  test("a plain commit is written as the run base", async () => {
    const root = repo();
    const head = git(root, ["rev-parse", "HEAD"]);
    const recorded = await dispatchOne(root);
    expect(recorded.base).toBe(head);
    expect(isInside(worktreesDir(root), recorded.worktree ?? "")).toBe(true);
    expect(recorded.kind).toBe("branch_merge_base");
  });

  test("a merge commit is the run base, not its first parent", async () => {
    const root = mergeRepo();
    const head = git(root, ["rev-parse", "HEAD"]);
    const firstParent = git(root, ["rev-parse", "HEAD^1"]);
    expect(head).not.toBe(firstParent);
    const recorded = await dispatchOne(root);
    expect(recorded.base).toBe(head);
    expect(recorded.base).not.toBe(firstParent);
    expect(isInside(worktreesDir(root), recorded.worktree ?? "")).toBe(true);
    expect(recorded.kind).toBe("branch_merge_base");
  });

  test("a merge commit does not turn a dirty attempt into a gate refusal", async () => {
    const { root, mergeHead, firstParent } = gateMergeRepo();
    const ctx = await activeStep(root, "regression");
    const run = mustExist(listRuns(ctx.db)[0], "run");
    expect(run.base_commit).toBe(mergeHead);
    expect(run.base_commit).not.toBe(firstParent);

    const worktree = mustExist(run.worktree_path, "worktree");
    writeFileSync(join(worktree, "step.ts"), "export const step = 0;\n");
    git(worktree, ["add", "step.ts"]);
    git(worktree, ["commit", "-q", "-m", "track step"]);
    writeFileSync(join(worktree, "step.ts"), "export const step = 1;\n");
    const dirty = recordRunBinding(ctx.db, { runId: run.id, root, now: ctx.clock.now(), evidence: null });
    expect(dirty.bound).toBe(false);
    expect(dirty.reason).toContain("uncommitted tracked changes");
    expect(dirty.reason).not.toContain("gate change refused");

    git(worktree, ["add", "step.ts"]);
    git(worktree, ["commit", "-q", "-m", "step file"]);
    const resultCommit = git(worktree, ["rev-parse", "HEAD"]);
    const clean = recordRunBinding(ctx.db, { runId: run.id, root, now: ctx.clock.now(), evidence: null });
    expect(clean.bound).toBe(true);
    const binding = readBinding(ctx.db, run.id);
    expect(binding.base_commit).toBe(mergeHead);
    expect(binding.result_commit).toBe(resultCommit);
    expect(JSON.parse(binding.changed_paths_json ?? "[]")).toEqual(["step.ts"]);
  });

  test("a stale plan base is refused at dispatch with stale_plan_base", async () => {
    const root = repo();
    const ctx = makeCtx({ root, attach: true });
    git(root, ["checkout", "-q", "-b", "side"]);
    writeFileSync(join(root, "side.txt"), "side\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "side"]);
    const side = git(root, ["rev-parse", "HEAD"]);
    git(root, ["checkout", "-q", "master"]);
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "stale base",
      goal: "refuse a base the branch does not contain",
      steps: [
        {
          key: "s1",
          title: "write a file",
          description: "write a file",
          acceptance: [{ kind: "command", command: "true" }],
        },
      ],
    });
    ctx.db.query("UPDATE plans SET status = 'active', branch = NULL, base_commit = ? WHERE id = ?").run(side, plan.id);
    ctx.db.query("UPDATE steps SET status = 'ready' WHERE plan_id = ?").run(plan.id);
    expect(await ctx.conductor.dispatchReadySteps()).toBe(0);
    expect(listRuns(ctx.db)).toHaveLength(0);
    const blocked = mustExist(
      checkedRow(
        z.object({ dispatch_blocked_json: z.string().nullable() }),
        ctx.db.query("SELECT dispatch_blocked_json FROM steps WHERE plan_id = ?").get(plan.id),
      ),
      "step",
    );
    expect(blocked.dispatch_blocked_json).toContain("stale_plan_base");
  });
});
