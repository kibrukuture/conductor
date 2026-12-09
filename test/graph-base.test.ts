import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshPlanBranch } from "#src/capabilities/truth/index.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { errorOf, makeCtx } from "#test/helpers.ts";

function git(root: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-graph-base-"));
  git(root, "init", "-q", "-b", "master");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  writeFileSync(join(root, "README.md"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "one");
  return root;
}

const STEPS = [
  {
    key: "s1",
    title: "one",
    description: "write one",
    acceptance: [{ kind: "command" as const, command: "bun -e 'process.exit(0)'" }],
  },
];

function createDraft(ctx: ReturnType<typeof makeCtx>) {
  return ctx.conductor.createPlan({
    sessionId: ctx.sessionId,
    title: "base refresh",
    goal: "refresh the branch base",
    steps: STEPS,
    requireApproach: false,
    author: "test",
  });
}

describe("refreshPlanBranch", () => {
  test("moves a draft branch to the current master and records the base", () => {
    const root = makeRepo();
    const ctx = makeCtx({ root, attach: true });
    const plan = createDraft(ctx);
    const branch = `conductor/${plan.id}`;
    const first = git(root, "rev-parse", "master");

    writeFileSync(join(root, "README.md"), "two\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "two");
    const second = git(root, "rev-parse", "master");
    expect(second).not.toBe(first);

    const result = refreshPlanBranch({ db: ctx.db, root, planId: plan.id, now: ctx.clock.now() });
    expect(result.moved).toBe(true);
    expect(result.baseCommit).toBe(second);
    expect(git(root, "rev-parse", branch)).toBe(second);
    const row = mustExist(
      rowOf<{ base_commit: string }>(ctx.db.query("SELECT base_commit FROM plans WHERE id = ?").get(plan.id)),
      "row",
    );
    expect(row.base_commit).toBe(second);

    const again = refreshPlanBranch({ db: ctx.db, root, planId: plan.id, now: ctx.clock.now() });
    expect(again.moved).toBe(false);
    expect(again.baseCommit).toBe(second);
  });

  test("refuses to move a branch that already has commits of its own", () => {
    const root = makeRepo();
    const ctx = makeCtx({ root, attach: true });
    const plan = createDraft(ctx);
    const branch = `conductor/${plan.id}`;

    git(root, "checkout", branch);
    writeFileSync(join(root, "work.txt"), "work\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "work");
    const work = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "master");

    writeFileSync(join(root, "README.md"), "three\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "three");

    let caught: unknown;
    try {
      refreshPlanBranch({ db: ctx.db, root, planId: plan.id, now: ctx.clock.now() });
    } catch (error) {
      caught = error;
    }
    expect(errorOf(caught).code).toBe("policy_denied");
    expect(git(root, "rev-parse", branch)).toBe(work);
  });
});
