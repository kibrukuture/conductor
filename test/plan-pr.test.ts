import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { type FinishPullRequestPort, type FinishRepo, finishPlan } from "#src/capabilities/truth/index.ts";
import { parseRecord } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRows } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const PLAN_ID = "pl-finish";

interface FixtureOptions {
  readonly stepStatus?: string;
  readonly finalCheck?: string;
  readonly branch?: string | null;
  readonly head?: string | null;
  readonly alreadyMerged?: boolean;
  readonly gate?: "pending" | "success" | "failure";
  readonly prHead?: string;
  readonly mergeLands?: boolean;
}

interface Fixture {
  readonly db: Database;
  readonly port: FinishPullRequestPort;
  readonly repo: FinishRepo;
  readonly calls: { opened: number; merged: number; deletedRemote: number; deletedLocal: number };
}

function fixture(options: FixtureOptions = {}): Fixture {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES ('ws', 'ws', '/tmp', '{}', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se', 'ws', 'opencode', 'rt', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit, final_check_status, created_at, updated_at)
     VALUES (?, 'se', 1, 'finish', 'goal', 'done', ?, 'base-sha', ?, ?, ?)`,
  ).run(
    PLAN_ID,
    options.branch === undefined ? "conductor/pl-finish" : options.branch,
    options.finalCheck ?? "passed",
    NOW,
    NOW,
  );
  ensurePlanFinish(db, PLAN_ID, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-one', ?, 1, 'one', 'one', 'd', '[]', '[]', ?, ?, ?)`,
  ).run(PLAN_ID, options.stepStatus ?? "done", NOW, NOW);

  const calls = { opened: 0, merged: 0, deletedRemote: 0, deletedLocal: 0 };
  let hasMerged = options.alreadyMerged === true;
  const head = options.head === undefined ? "head-sha" : options.head;

  const port: FinishPullRequestPort = {
    openOrFind: (input) => {
      calls.opened += 1;
      return Promise.resolve({ number: 7, headSha: options.prHead ?? input.headSha, url: "https://example/7" });
    },
    findMerged: () =>
      Promise.resolve(
        options.alreadyMerged
          ? { commit: "merge-sha", head: options.head ?? "head-sha", number: 7, url: "https://example/7" }
          : null,
      ),
    gateState: () => Promise.resolve(options.gate ?? "success"),
    merge: () => {
      calls.merged += 1;
      if (options.mergeLands !== false) hasMerged = true;
      return Promise.resolve(options.mergeLands === false ? "" : "merge-sha");
    },
    deleteBranch: () => {
      calls.deletedRemote += 1;
      return Promise.resolve();
    },
  };
  const repo: FinishRepo = {
    fetch: () => undefined,
    pushBranch: () => undefined,
    branchHead: () => head,
    isAncestor: () => hasMerged,
    deleteLocal: () => {
      calls.deletedLocal += 1;
    },
  };
  return { db, port, repo, calls };
}

function request(setup: Fixture, overrides: Record<string, unknown> = {}) {
  return {
    db: setup.db,
    planId: PLAN_ID,
    now: NOW,
    waitMs: 0,
    port: setup.port,
    repo: setup.repo,
    isProven: () => true,
    ...overrides,
  };
}

describe("finish plan", () => {
  test("opens the PR, merges, records the head and merge commit, and deletes the branch", async () => {
    const setup = fixture();
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    if (!outcome.merged) return;
    expect(outcome.head).toBe("head-sha");
    expect(outcome.mergeCommit).toBe("merge-sha");
    expect(outcome.prNumber).toBe(7);
    expect(outcome.isBranchDeleted).toBe(true);
    expect(setup.calls).toEqual({ opened: 1, merged: 1, deletedRemote: 1, deletedLocal: 1 });

    const events = checkedRows(
      z.object({ event: z.string(), commit_sha: z.string(), payload_json: z.string() }),
      setup.db.query("SELECT event, commit_sha, payload_json FROM truth_events WHERE event = 'plan.merged'").all(),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.commit_sha).toBe("head-sha");
    const payload = parseRecord(events[0]?.payload_json ?? "{}");
    expect(payload["mergeCommit"]).toBe("merge-sha");
    expect(payload["head"]).toBe("head-sha");
  });

  test("an incomplete plan is refused", async () => {
    const outcome = await finishPlan(request(fixture({ stepStatus: "pending" })));
    expect(outcome.merged).toBe(false);
    expect(outcome.merged ? "" : outcome.kind).toBe("incomplete");
  });

  test("a pending final check is refused", async () => {
    const outcome = await finishPlan(request(fixture({ finalCheck: "pending" })));
    expect(outcome.merged ? "" : outcome.kind).toBe("gate_not_passed");
  });

  test("a missing branch is refused", async () => {
    const outcome = await finishPlan(request(fixture({ branch: null })));
    expect(outcome.merged ? "" : outcome.kind).toBe("branch_missing");
    const gone = await finishPlan(request(fixture({ head: null })));
    expect(gone.merged ? "" : gone.kind).toBe("branch_missing");
  });

  test("a moved branch and a failing or pending gate are refused", async () => {
    expect((await finishPlan(request(fixture({ prHead: "other" })))).merged ? "" : "moved").toBe("moved");
    const failed = await finishPlan(request(fixture({ gate: "failure" })));
    expect(failed.merged ? "" : failed.kind).toBe("gate_failed");
    const pending = await finishPlan(request(fixture({ gate: "pending" })));
    expect(pending.merged ? "" : pending.kind).toBe("gate_pending");
  });

  test("a merge that does not land is refused and records nothing", async () => {
    const setup = fixture({ mergeLands: false });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged ? "" : outcome.kind).toBe("unmerged");
    expect(setup.calls.deletedRemote).toBe(0);
    expect(setup.calls.deletedLocal).toBe(0);
    const events = setup.db.query("SELECT id FROM truth_events WHERE event = 'plan.merged'").all();
    expect(events).toHaveLength(0);
  });

  test("an already merged branch is recorded, not refused", async () => {
    const setup = fixture({ alreadyMerged: true });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    if (!outcome.merged) return;
    expect(outcome.mergeCommit).toBe("merge-sha");
    expect(setup.calls.merged).toBe(0);
    const events = setup.db.query("SELECT id FROM truth_events WHERE event = 'plan.merged'").all();
    expect(events).toHaveLength(1);
  });
});
