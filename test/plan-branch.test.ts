import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  appendTruthEvent,
  checkPlanBranch,
  createPlanBranch,
  deletePlanBranch,
  ensurePlanBranch,
  readPlanBranch,
} from "#src/capabilities/truth/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { recordList } from "#src/shared/core.ts";
import { type Database, openDatabase } from "#src/shared/db.ts";
import { checkedRows, countRowSchema } from "#src/shared/schema.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;
const PLAN_ID = "01MPLAN";

interface Fixture {
  readonly db: Database;
  readonly root: string;
}

function git(root: string, args: readonly string[]): string {
  const run = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.toString()}`);
  return run.stdout.toString().trim();
}

function commitFile(root: string, name: string, text: string): string {
  writeFileSync(join(root, name), text);
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", name]);
  return git(root, ["rev-parse", "HEAD"]);
}

function fixture(status = "awaiting_approval"): Fixture {
  const root = mkdtempSync(join(tmpdir(), "conductor-plan-branch-"));
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["config", "user.email", "conductor@local"]);
  git(root, ["config", "user.name", "Conductor"]);
  commitFile(root, "base.txt", "base\n");

  const db = openDatabase(":memory:");
  mkdirSync(join(root, "src"), { recursive: true });
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', ?, ?, ?)").run(
    root,
    NOW,
    NOW,
  );
  db.query(
    `INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at)
     VALUES ('session', 'ws', 'generic-http', 'runtime', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at)
     VALUES (?, 'session', 1, 'plan', 'goal', ?, ?, ?)`,
  ).run(PLAN_ID, status, NOW, NOW);
  return { db, root };
}

function request(setup: Fixture, overrides: Record<string, unknown> = {}) {
  return { db: setup.db, root: setup.root, planId: PLAN_ID, now: NOW, ...overrides };
}

function branchExists(root: string): boolean {
  const run = Bun.spawnSync(
    ["git", "-C", root, "rev-parse", "--verify", "--quiet", `refs/heads/conductor/${PLAN_ID}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  return run.exitCode === 0;
}

function recordsOf(input: unknown): Record<string, unknown>[] {
  return recordList(input);
}

describe("plan branch lifecycle", () => {
  test("creates one branch from the current master and records its base", () => {
    const setup = fixture();
    const masterTip = git(setup.root, ["rev-parse", "master"]);
    const record = createPlanBranch(request(setup));

    expect(record.planId).toBe(PLAN_ID);
    expect(record.branch).toBe(`conductor/${PLAN_ID}`);
    expect(record.baseCommit).toBe(masterTip);
    expect(git(setup.root, ["rev-parse", `conductor/${PLAN_ID}`])).toBe(masterTip);

    const stored = readPlanBranch(setup.db, PLAN_ID);
    expect(stored).not.toBeNull();
    expect(stored?.baseCommit).toBe(masterTip);

    const events = checkedRows(
      z.object({ event: z.string(), commit_sha: z.string() }),
      setup.db.query("SELECT event, commit_sha FROM truth_events WHERE event = 'plan.branch_created'").all(),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.commit_sha).toBe(masterTip);
  });

  test("a second activation is refused and leaves the base unchanged", () => {
    const setup = fixture();
    const first = createPlanBranch(request(setup));
    commitFile(setup.root, "later.txt", "later\n");

    expect(() => createPlanBranch(request(setup, { now: NOW + 1 }))).toThrow("already has branch");
    expect(git(setup.root, ["rev-parse", `conductor/${PLAN_ID}`])).toBe(first.baseCommit);
    expect(readPlanBranch(setup.db, PLAN_ID)?.baseCommit).toBe(first.baseCommit);
  });

  test("a pre-existing branch is refused as a duplicate", () => {
    const setup = fixture();
    git(setup.root, ["branch", `conductor/${PLAN_ID}`, "master"]);

    expect(() => createPlanBranch(request(setup))).toThrow("already exists");
    expect(readPlanBranch(setup.db, PLAN_ID)).toBeNull();
  });

  test("a finished plan takes no branch", () => {
    const setup = fixture("done");
    expect(() => createPlanBranch(request(setup))).toThrow("takes no branch");
  });

  test("a missing base branch is refused", () => {
    const setup = fixture();
    expect(() => createPlanBranch(request(setup, { baseRef: "absent" }))).toThrow("cannot resolve base branch");
  });

  test("the recorded branch and base verify", () => {
    const setup = fixture();
    const created = createPlanBranch(request(setup));
    const checked = checkPlanBranch(request(setup));
    expect(checked.branch).toBe(created.branch);
    expect(checked.baseCommit).toBe(created.baseCommit);
  });

  test("a branch without a recorded base is refused", () => {
    const setup = fixture();
    createPlanBranch(request(setup));
    setup.db.query("UPDATE plans SET base_commit = NULL WHERE id = ?").run(PLAN_ID);
    expect(() => checkPlanBranch(request(setup))).toThrow("no recorded branch and base");
  });

  test("a branch created from a foreign base is refused", () => {
    const setup = fixture();
    createPlanBranch(request(setup));
    git(setup.root, ["checkout", "-q", "--orphan", "foreign"]);
    commitFile(setup.root, "foreign.txt", "foreign\n");
    git(setup.root, ["checkout", "-q", "master"]);
    git(setup.root, ["branch", "-f", `conductor/${PLAN_ID}`, "foreign"]);

    expect(() => checkPlanBranch(request(setup))).toThrow("does not descend");
  });

  test("a missing branch is a named failure", () => {
    const setup = fixture();
    createPlanBranch(request(setup));
    git(setup.root, ["branch", "-D", `conductor/${PLAN_ID}`]);
    expect(() => checkPlanBranch(request(setup))).toThrow("is missing");
  });

  test("deleting before plan.landed is denied and keeps the branch", () => {
    const setup = fixture();
    createPlanBranch(request(setup));
    expect(() => deletePlanBranch(request(setup))).toThrow("has not landed");
    expect(branchExists(setup.root)).toBe(true);
  });

  test("a landed plan's branch is deleted and the record cleared", () => {
    const setup = fixture();
    createPlanBranch(request(setup));
    appendTruthEvent(setup.db, {
      stepId: null,
      runId: null,
      event: "plan.landed",
      commitSha: "landed",
      payload: { planId: PLAN_ID, branch: `conductor/${PLAN_ID}` },
      now: NOW + 1,
    });

    expect(deletePlanBranch(request(setup, { now: NOW + 2 }))).toBe(true);
    expect(branchExists(setup.root)).toBe(false);
    expect(readPlanBranch(setup.db, PLAN_ID)).toBeNull();

    const events = checkedRows(
      z.object({ event: z.string() }),
      setup.db.query("SELECT event FROM truth_events WHERE event = 'plan.branch_deleted'").all(),
    );
    expect(events).toHaveLength(1);
    expect(deletePlanBranch(request(setup, { now: NOW + 3 }))).toBe(false);
  });
});

describe("plan branch wiring", () => {
  test("ensurePlanBranch adopts an existing branch that descends from master", () => {
    const setup = fixture();
    const masterTip = git(setup.root, ["rev-parse", "master"]);
    git(setup.root, ["branch", `conductor/${PLAN_ID}`, "master"]);

    const adopted = ensurePlanBranch({ ...request(setup), adoptExisting: true });
    expect(adopted.branch).toBe(`conductor/${PLAN_ID}`);
    expect(adopted.baseCommit).toBe(masterTip);
    expect(readPlanBranch(setup.db, PLAN_ID)?.baseCommit).toBe(masterTip);

    const repeated = ensurePlanBranch({ ...request(setup, { now: NOW + 1 }), adoptExisting: true });
    expect(repeated.baseCommit).toBe(masterTip);
    expect(
      checkedRows(
        countRowSchema,
        setup.db.query("SELECT COUNT(*) AS n FROM truth_events WHERE event = 'plan.branch_created'").all(),
      )[0]?.n,
    ).toBe(1);
  });

  test("ensurePlanBranch refuses a recorded foreign branch", () => {
    const setup = fixture();
    setup.db.query("UPDATE plans SET branch = 'conductor/other' WHERE id = ?").run(PLAN_ID);
    expect(() => ensurePlanBranch(request(setup))).toThrow("foreign branch");
  });

  test("createPlan records and creates the branch from master", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-plan-create-"));
    git(root, ["init", "-q", "-b", "master"]);
    git(root, ["config", "user.email", "conductor@local"]);
    git(root, ["config", "user.name", "Conductor"]);
    commitFile(root, "base.txt", "base\n");
    const masterTip = git(root, ["rev-parse", "master"]);
    const context = makeCtx({ root, attach: true });

    const plan = context.conductor.createPlan({
      sessionId: context.sessionId,
      title: "branch plan",
      goal: "create its branch",
      steps: [
        {
          key: "one",
          title: "one",
          description: "write a file",
          acceptance: [{ kind: "file", path: "a.txt", contains: "one" }],
        },
      ],
    });

    const branch = `conductor/${plan.id}`;
    expect(plan.branch).toBe(branch);
    expect(plan.base_commit).toBe(masterTip);
    expect(git(root, ["rev-parse", branch])).toBe(masterTip);

    const events = checkedRows(
      z.object({ event: z.string(), commit_sha: z.string() }),
      context.db.query("SELECT event, commit_sha FROM truth_events WHERE event = 'plan.branch_created'").all(),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.commit_sha).toBe(masterTip);
  });

  test("status lists the active plan branch", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-plan-status-"));
    git(root, ["init", "-q", "-b", "master"]);
    git(root, ["config", "user.email", "conductor@local"]);
    git(root, ["config", "user.name", "Conductor"]);
    commitFile(root, "base.txt", "base\n");
    const context = makeCtx({
      root,
      attach: true,
      config: { ...DEFAULT_CONFIG, policy: { ...DEFAULT_CONFIG.policy } },
    });

    const plan = context.conductor.createPlan({
      sessionId: context.sessionId,
      title: "status plan",
      goal: "show its branch",
      steps: [
        {
          key: "one",
          title: "one",
          description: "write a file",
          acceptance: [{ kind: "file", path: "a.txt", contains: "one" }],
        },
      ],
    });
    context.conductor.submitPlan(plan.id);

    const active = recordsOf(context.conductor.status()["active_plan_branches"]);
    expect(active.length).toBeGreaterThan(0);
    const entry = active.find((item) => item["branch"] === `conductor/${plan.id}`);
    expect(entry).toBeDefined();
  });
});
