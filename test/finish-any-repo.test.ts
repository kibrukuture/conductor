import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlan } from "#src/capabilities/plans/index.ts";
import { CHECKS_APPEAR_MS, mainBranch, pullRequestGate } from "#src/capabilities/truth/index.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { standInCompliantCheck } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;

function git(root: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim();
}

function repo(branch: string): string {
  const root = mkdtempSync(join(tmpdir(), "conductor-any-repo-"));
  git(root, "init", "-q", "-b", branch);
  git(root, "config", "user.email", "owner@example.test");
  git(root, "config", "user.name", "Owner");
  writeFileSync(join(root, ".gitignore"), ".conductor/\n");
  writeFileSync(join(root, "base.txt"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

/** An agent that writes added.txt in the folder its prompt names. */
function startPlan(root: string) {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(NOW);
  const runtime = new FakeRuntime({
    now: () => clock.now(),
    onPrompt: (_session, prompt) => {
      const workDir = /Work in (\S+) on branch/.exec(prompt)?.[1];
      if (workDir) writeFileSync(join(workDir, "added.txt"), "added\n");
    },
  });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({
    checkTarget: standInCompliantCheck,
    db,
    clock,
    runtime,
    ownerId: "daemon",
    workspaceRoot: root,
  });
  const workspace = mustExist(conductor.registerWorkspace({ name: "w", rootPath: root }), "workspace");
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "tester");
  const plan = conductor.createPlan({
    sessionId: session.id,
    title: "add a file",
    goal: "g",
    steps: [
      {
        key: "s1",
        title: "one",
        description: "write",
        acceptance: [{ kind: "command", command: "test -f added.txt" }],
      },
    ],
  });
  conductor.submitPlan(plan.id);
  const planStatus = () => getPlan(db, plan.id)?.status;
  const run = async (count: number) => {
    for (let index = 0; index < count && planStatus() !== "done"; index += 1) {
      await conductor.tick();
      clock.advance(10 * 60_000);
    }
  };
  return { plan, planStatus, run };
}

describe("a project with no remote", () => {
  test.each(["master", "main", "trunk"])(
    "is finished by a local merge into %s",
    async (branch) => {
      const root = repo(branch);
      const { plan, planStatus, run } = startPlan(root);
      await run(12);

      expect(planStatus()).toBe("done");
      expect(git(root, "show", `${branch}:added.txt`)).toBe("added");
      // The owner's checkout is on the result, and the plan branch is gone.
      expect(readFileSync(join(root, "added.txt"), "utf8")).toBe("added\n");
      expect(git(root, "status", "--porcelain")).toBe("");
      expect(git(root, "branch", "--list", `conductor/${plan.id}`)).toBe("");
    },
    60_000,
  );

  test("never overwrites the owner's uncommitted file; it merges once the file is out of the way", async () => {
    const root = repo("main");
    writeFileSync(join(root, "added.txt"), "the owner's own draft\n");
    const { planStatus, run } = startPlan(root);
    await run(8);
    expect(planStatus()).not.toBe("done");
    expect(readFileSync(join(root, "added.txt"), "utf8")).toBe("the owner's own draft\n");

    git(root, "clean", "-q", "-f", "added.txt");
    expect(existsSync(join(root, "added.txt"))).toBe(false);
    await run(12);
    expect(planStatus()).toBe("done");
    expect(readFileSync(join(root, "added.txt"), "utf8")).toBe("added\n");
  }, 60_000);
});

test("the main branch is the remote's default when there is one", () => {
  const origin = repo("develop");
  git(origin, "branch", "master");
  const clone = mkdtempSync(join(tmpdir(), "conductor-clone-"));
  git(clone, "clone", "-q", origin, ".");
  expect(mainBranch(clone)).toBe("develop");
});

describe("the pull request gate", () => {
  const passed = (name: string) => ({ name, conclusion: "SUCCESS" });
  const settled = NOW - CHECKS_APPEAR_MS;

  test("a check named gate decides alone, as soon as it ends", () => {
    const checks = [passed("gate"), { name: "lint", conclusion: "FAILURE" }];
    expect(pullRequestGate({ checks, updatedAt: NOW }, NOW)).toBe("success");
    expect(pullRequestGate({ checks: [{ name: "gate", conclusion: null }], updatedAt: settled }, NOW)).toBe("pending");
  });

  test("without one, every check must pass", () => {
    const skipped = { name: "deploy", conclusion: "SKIPPED" };
    expect(pullRequestGate({ checks: [passed("test"), skipped], updatedAt: settled }, NOW)).toBe("success");
    const running = { name: "build", conclusion: null };
    expect(pullRequestGate({ checks: [passed("test"), running], updatedAt: settled }, NOW)).toBe("pending");
    const failed = { name: "build", conclusion: "FAILURE" };
    expect(pullRequestGate({ checks: [passed("test"), failed], updatedAt: NOW }, NOW)).toBe("failure");
  });

  test("a project with no checks passes only after they had time to appear", () => {
    expect(pullRequestGate({ checks: [], updatedAt: NOW }, NOW)).toBe("pending");
    expect(pullRequestGate({ checks: [passed("secret scan")], updatedAt: NOW }, NOW)).toBe("pending");
    expect(pullRequestGate({ checks: [], updatedAt: null }, NOW)).toBe("pending");
    expect(pullRequestGate({ checks: [], updatedAt: settled }, NOW)).toBe("success");
  });
});
