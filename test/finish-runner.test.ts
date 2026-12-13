import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ensurePlanFinish } from "#src/capabilities/plans/adapters/finish-record.ts";
import { getPlan } from "#src/capabilities/plans/index.ts";
import {
  appendTruthEvent,
  type FinishPullRequestPort,
  type FinishRepo,
  finishPlan,
} from "#src/capabilities/truth/index.ts";
import { setPlanFinishStatus } from "#src/engine/domain.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedJson, checkedRow, checkedRows, idRowSchema } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const PLAN = "pl-finish-runner";

interface Options {
  readonly gate?: "pending" | "success" | "failure";
  readonly mergeLands?: boolean;
  readonly branchDeleteFails?: boolean;
  readonly merged?: boolean;
  readonly mergeVisibleAfterFetch?: boolean;
  readonly fetchSeesMerge?: boolean;
  readonly lagHead?: string;
  readonly noCommits?: boolean;
  readonly deleteRemoteFails?: boolean;
}

interface Fixture {
  readonly db: Database;
  readonly port: FinishPullRequestPort;
  readonly repo: FinishRepo;
  readonly calls: { opened: number; merged: number; deletedRemote: number; deletedLocal: number; fetched: number };
  allowDelete(): void;
}

function fixture(options: Options = {}): Fixture {
  const db = openDatabase(":memory:");
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws','/tmp',?,?)").run(
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit, final_check_status, created_at, updated_at)
     VALUES (?, 'se', 1, 'finish', 'goal', 'active', 'conductor/x', 'base-sha', 'passed', ?, ?)`,
  ).run(PLAN, NOW, NOW);
  ensurePlanFinish(db, PLAN, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-one', ?, 1, 'one', 'one', 'd', '[]', '[]', 'done', ?, ?)`,
  ).run(PLAN, NOW, NOW);

  const calls = { opened: 0, merged: 0, deletedRemote: 0, deletedLocal: 0, fetched: 0 };
  let hasMerged = options.merged === true;
  let branchDeleteFails = options.branchDeleteFails === true;
  const port: FinishPullRequestPort = {
    openOrFind: (input) => {
      calls.opened += 1;
      const headSha = options.lagHead && calls.opened === 1 ? options.lagHead : input.headSha;
      return Promise.resolve({ number: 7, headSha, url: "https://example/7" });
    },
    findMerged: () =>
      Promise.resolve(
        options.merged ? { commit: "merge-sha", head: "head-sha", number: 7, url: "https://example/7" } : null,
      ),
    gateState: () => Promise.resolve(options.gate ?? "success"),
    merge: () => {
      calls.merged += 1;
      if (options.mergeLands !== false && options.mergeVisibleAfterFetch !== true) hasMerged = true;
      return Promise.resolve(options.mergeLands === false ? "" : "merge-sha");
    },
    deleteBranch: () => {
      calls.deletedRemote += 1;
      return options.deleteRemoteFails === true
        ? Promise.reject(new Error("remote branch is gone"))
        : Promise.resolve();
    },
  };
  const repo: FinishRepo = {
    fetch: () => {
      calls.fetched += 1;
      if (options.fetchSeesMerge !== false) hasMerged = true;
    },
    pushBranch: () => undefined,
    branchHead: () => (options.noCommits === true ? "base-sha" : "head-sha"),
    isAncestor: (commit, base) => {
      if (commit === "base-sha") return options.noCommits === true;
      if (commit === "old-head") return base === "head-sha";
      if (commit === "merge-sha") return hasMerged;
      return false;
    },
    deleteLocal: () => {
      if (branchDeleteFails) throw new Error("cannot delete local branch");
      calls.deletedLocal += 1;
    },
  };
  return {
    db,
    port,
    repo,
    calls,
    allowDelete: () => {
      branchDeleteFails = false;
    },
  };
}

function request(setup: Fixture) {
  return { db: setup.db, planId: PLAN, now: NOW, waitMs: 0, port: setup.port, repo: setup.repo, isProven: () => true };
}

function planOf(db: Database) {
  return mustExist(getPlan(db, PLAN), "plan");
}

function mergeEvents(db: Database): { id: string }[] {
  return checkedRows(idRowSchema, db.query("SELECT id FROM truth_events WHERE event = 'plan.merged'").all());
}

describe("finish runner", () => {
  test("a pending gate is waiting, not done", async () => {
    const setup = fixture({ gate: "pending" });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged ? "" : outcome.kind).toBe("gate_pending");
    expect(planOf(setup.db).finish_status).toBe("waiting");
    expect(planOf(setup.db).status).toBe("active");
  });

  test("a green gate merges, then records and deletes", async () => {
    const setup = fixture();
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    const plan = planOf(setup.db);
    expect(plan.finish_status).toBe("merged");
    expect(plan.status).toBe("done");
    expect(setup.calls.deletedRemote).toBe(1);
    expect(setup.calls.deletedLocal).toBe(1);
    expect(setup.calls.fetched).toBeGreaterThanOrEqual(2);
    expect(mergeEvents(setup.db)).toHaveLength(1);
  });

  test("a failed branch delete waits and records nothing until the retry", async () => {
    const setup = fixture({ branchDeleteFails: true });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged ? "" : outcome.kind).toBe("branch_delete");
    const plan = planOf(setup.db);
    expect(plan.finish_status).toBe("waiting");
    expect(plan.status).toBe("active");
    expect(mergeEvents(setup.db)).toHaveLength(0);
  });

  test("a recorded merge completes a plan even if the phase was failed", async () => {
    const setup = fixture();
    appendTruthEvent(setup.db, {
      stepId: null,
      runId: null,
      event: "plan.merged",
      commitSha: "head-sha",
      payload: { planId: PLAN, mergeCommit: "merge-sha", head: "head-sha", pr: 7, url: "https://example/7" },
      now: NOW,
    });
    expect(setPlanFinishStatus(setup.db, PLAN, "failed", NOW, { check: "gate", owner: "ops" })).toBe(true);
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    const plan = planOf(setup.db);
    expect(plan.finish_status).toBe("merged");
    expect(plan.status).toBe("done");
  });

  test("a failed finish can be retried after the cause is fixed", async () => {
    const setup = fixture({ branchDeleteFails: true });
    const first = await finishPlan(request(setup));
    expect(first.merged ? "" : first.kind).toBe("branch_delete");
    expect(planOf(setup.db).status).toBe("active");
    expect(planOf(setup.db).finish_status).toBe("waiting");
    setup.allowDelete();
    const retry = await finishPlan(request(setup));
    expect(retry.merged).toBe(true);
    const plan = planOf(setup.db);
    expect(plan.finish_status).toBe("merged");
    expect(plan.status).toBe("done");
  });

  test("the merge is verified on origin after a fetch, not a stale ref", async () => {
    const setup = fixture({ mergeVisibleAfterFetch: true });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    expect(setup.calls.fetched).toBeGreaterThanOrEqual(1);
  });

  test("a PR head that is behind catches up instead of reading as moved", async () => {
    const setup = fixture({ lagHead: "old-head" });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    expect(setup.calls.opened).toBeGreaterThanOrEqual(2);
  });

  test("a merge that never reaches origin waits for a retry", async () => {
    const setup = fixture({ mergeVisibleAfterFetch: true, fetchSeesMerge: false });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged ? "" : outcome.kind).toBe("unmerged");
    expect(planOf(setup.db).finish_status).toBe("waiting");
    expect(planOf(setup.db).status).toBe("active");
  });

  test("a branch with no commits lands without a pull request", async () => {
    const setup = fixture({ noCommits: true });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    expect(setup.calls.opened).toBe(0);
    expect(setup.calls.merged).toBe(0);
    expect(setup.calls.deletedLocal).toBe(1);
    const plan = planOf(setup.db);
    expect(plan.finish_status).toBe("merged");
    expect(plan.status).toBe("done");
    const event = mustExist(
      checkedRow(
        z.object({ payload_json: z.string() }),
        setup.db.query("SELECT payload_json FROM truth_events WHERE event = 'plan.merged'").get(),
      ),
      "event",
    );
    const payload = checkedJson(
      z.object({ mergeCommit: z.string(), pr: z.number(), isNoChange: z.boolean() }),
      event.payload_json,
      {
        mergeCommit: "",
        pr: -1,
        isNoChange: false,
      },
    );
    expect(payload).toMatchObject({ mergeCommit: "base-sha", pr: 0, isNoChange: true });
  });

  test("a no-commit branch that never reached origin still lands", async () => {
    const setup = fixture({ noCommits: true, deleteRemoteFails: true });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    expect(setup.calls.deletedLocal).toBe(1);
    expect(planOf(setup.db).finish_status).toBe("merged");
  });

  test("a recorded no-change merge retries without reopening a pull request", async () => {
    const setup = fixture({ noCommits: true });
    appendTruthEvent(setup.db, {
      stepId: null,
      runId: null,
      event: "plan.merged",
      commitSha: "base-sha",
      payload: {
        planId: PLAN,
        head: "base-sha",
        mergeCommit: "base-sha",
        pr: 0,
        url: "",
        isNoChange: true,
      },
      now: NOW,
    });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    expect(outcome.merged ? outcome.prNumber : -1).toBe(0);
    expect(setup.calls.opened).toBe(0);
    expect(planOf(setup.db).finish_status).toBe("merged");
    const finish = mustExist(
      checkedRow(
        z.object({ finish_pr_json: z.string().nullable() }),
        setup.db.query("SELECT finish_pr_json FROM plan_finish WHERE plan_id = ?").get(PLAN),
      ),
      "finish",
    );
    const pr = checkedJson(z.object({ state: z.string() }), finish.finish_pr_json ?? "", { state: "" });
    expect(pr.state).toBe("none");
  });

  test("an already merged pull request is reused, not reopened", async () => {
    const setup = fixture({ merged: true });
    const outcome = await finishPlan(request(setup));
    expect(outcome.merged).toBe(true);
    expect(setup.calls.opened).toBe(0);
    expect(setup.calls.merged).toBe(0);
    expect(setup.calls.deletedRemote).toBe(1);
  });
});
