import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mustExist } from "#src/shared/core.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-plan-contract-"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

function repoWithoutMaster(): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-plan-contract-empty-"));
  git(root, ["init", "-q", "-b", "main"]);
  return root;
}

const STEPS = [
  {
    key: "s1",
    title: "one",
    description: "one",
    acceptance: [{ kind: "command", command: "true" }],
  },
];

describe("plan contract", () => {
  test("a repo plan records conductor/<id> and the master head as base", () => {
    const root = repo();
    const ctx = makeCtx({ root, attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "contract",
      goal: "contract",
      steps: STEPS,
    });
    expect(plan.branch).toBe(`conductor/${plan.id}`);
    expect(plan.base_commit).toBe(git(root, ["rev-parse", "master"]));
  });

  test("a repository with no master refuses the plan and rolls it back", () => {
    const root = repoWithoutMaster();
    const ctx = makeCtx({ root, attach: true });
    expect(() =>
      ctx.conductor.createPlan({ sessionId: ctx.sessionId, title: "contract", goal: "contract", steps: STEPS }),
    ).toThrow("base from master");
    const count = mustExist(ctx.db.query("SELECT COUNT(*) AS n FROM plans").get(), "count");
    expect(count).toEqual({ n: 0 });
  });

  test("a workspace outside a repository keeps the explicit no-code path", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "contract",
      goal: "contract",
      steps: STEPS,
    });
    expect(plan.branch).toBe(`conductor/${plan.id}`);
    expect(plan.base_commit).toBeNull();
  });
});
