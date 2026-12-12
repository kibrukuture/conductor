import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  ensurePlanFinish,
  movePlanFinishStatus,
  recordFinishMerge,
} from "#src/capabilities/plans/adapters/finish-record.ts";
import { isPlanLanded } from "#src/capabilities/steward/application/landed.ts";
import type {
  LandedMergedPullRequest,
  LandedOpenPullRequest,
  LandedPorts,
} from "#src/capabilities/steward/domain/landed.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { mustExist, parseRecord } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow } from "#src/shared/schema.ts";

const NOW = 1_700_000_000_000;
const PLAN = "pl-landed";
const BRANCH = "conductor/pl-landed";
const HEAD = "head-sha";
const MERGE = "merge-sha";

interface FakeState {
  readonly local: boolean;
  readonly origin: boolean;
  readonly ancestor: boolean;
  readonly open: LandedOpenPullRequest | null;
  readonly merged: LandedMergedPullRequest | null;
}

function fakePorts(overrides: Partial<FakeState> = {}): { ports: LandedPorts; calls: string[] } {
  const state: FakeState = {
    local: false,
    origin: false,
    ancestor: true,
    open: null,
    merged: null,
    ...overrides,
  };
  const calls: string[] = [];
  return {
    calls,
    ports: {
      localBranchExists: () => state.local,
      originBranchExists: () => state.origin,
      isAncestor: (_commit, base) => {
        calls.push(base);
        return state.ancestor;
      },
      findOpenPr: () => Promise.resolve(state.open),
      findMergedPr: () => Promise.resolve(state.merged),
    },
  };
}

function fixture(): { db: Database; planId: string } {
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
     VALUES (?, 'se', 1, 'landed', 'goal', 'done', ?, 'base-sha', 'passed', ?, ?)`,
  ).run(PLAN, BRANCH, NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-one', ?, 1, 'one', 'one', 'd', '[]', '[]', 'done', ?, ?)`,
  ).run(PLAN, NOW, NOW);
  ensurePlanFinish(db, PLAN, NOW);
  movePlanFinishStatus(db, PLAN, "pending", NOW);
  recordFinishMerge(db, PLAN, { number: 7, url: "https://example.test/pr/7", headSha: HEAD }, MERGE, NOW);
  movePlanFinishStatus(db, PLAN, "merged", NOW);
  appendTruthEvent(db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: HEAD,
    payload: {
      planId: PLAN,
      branch: BRANCH,
      head: HEAD,
      mergeCommit: MERGE,
      base: "master",
      pr: 7,
      url: "https://example.test/pr/7",
    },
    now: NOW,
  });
  return { db, planId: PLAN };
}

function eventPayload(db: Database): { id: string; payload_json: string | null } {
  return mustExist(
    checkedRow(
      z.object({ id: z.string(), payload_json: z.string().nullable() }),
      db.query("SELECT id, payload_json FROM truth_events WHERE event = 'plan.merged' LIMIT 1").get(),
    ),
    "merge event",
  );
}

function replaceEventPayload(db: Database, payload: Record<string, unknown>): void {
  db.query("UPDATE truth_events SET payload_json = ? WHERE event = 'plan.merged'").run(JSON.stringify(payload));
}

function setFinishPr(db: Database, value: unknown): void {
  db.query("UPDATE plan_finish SET finish_pr_json = ? WHERE plan_id = ?").run(
    value === null ? null : JSON.stringify(value),
    PLAN,
  );
}

describe("the landed predicate", () => {
  test("the full set of facts is landed", async () => {
    const { db } = fixture();
    const fake = fakePorts();
    const result = await isPlanLanded(db, fake.ports, PLAN);
    expect(result).toEqual({ landed: true, missing: [] });
    expect(fake.calls).toEqual(["origin/master"]);
  });

  test("a no-change landing with no pull request is landed", async () => {
    const { db } = fixture();
    setFinishPr(db, { number: 0, url: "", headSha: HEAD, state: "none" });
    db.query("UPDATE plan_finish SET finish_merge_commit = ? WHERE plan_id = ?").run(HEAD, PLAN);
    replaceEventPayload(db, {
      planId: PLAN,
      branch: BRANCH,
      head: HEAD,
      mergeCommit: HEAD,
      base: "master",
      pr: 0,
      url: "",
      isNoChange: true,
    });
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result).toEqual({ landed: true, missing: [] });
  });

  test("a no-change record without the explicit event flag is not landed", async () => {
    const { db } = fixture();
    setFinishPr(db, { number: 0, url: "", headSha: HEAD, state: "none" });
    db.query("UPDATE plan_finish SET finish_merge_commit = ? WHERE plan_id = ?").run(HEAD, PLAN);
    replaceEventPayload(db, {
      planId: PLAN,
      branch: BRANCH,
      head: HEAD,
      mergeCommit: HEAD,
      base: "master",
      pr: 0,
      url: "",
    });
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("finish_pull_request");
  });

  test("a missing plan is not landed", async () => {
    const db = openDatabase(":memory:");
    const fake = fakePorts();
    expect(await isPlanLanded(db, fake.ports, "missing")).toEqual({ landed: false, missing: ["plan"] });
  });

  test("a plan that is not done is not landed", async () => {
    const { db } = fixture();
    db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("status");
  });

  test("a final check that has not passed is not landed", async () => {
    const { db } = fixture();
    db.query("UPDATE plans SET final_check_status = 'pending' WHERE id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("final_check");
  });

  test("a missing finish record is not landed", async () => {
    const { db } = fixture();
    db.query("DELETE FROM plan_finish WHERE plan_id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result).toEqual({ landed: false, missing: ["finish_record"] });
  });

  test("a finish that is not merged is not landed", async () => {
    const { db } = fixture();
    db.query("UPDATE plan_finish SET finish_status = 'waiting' WHERE plan_id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("finish_status");
  });

  test("a missing merge commit is not landed and is not inferred", async () => {
    const { db } = fixture();
    db.query("UPDATE plan_finish SET finish_merge_commit = NULL WHERE plan_id = ?").run(PLAN);
    const fake = fakePorts({
      merged: { commit: "228dbc13", head: HEAD, number: 9, url: "https://example.test/pr/9" },
    });
    const result = await isPlanLanded(db, fake.ports, PLAN);
    expect(result).toEqual({ landed: false, missing: ["finish_merge_commit"] });
    expect(fake.calls).toEqual([]);
  });

  test("a missing merged-at time is not landed", async () => {
    const { db } = fixture();
    db.query("UPDATE plan_finish SET finish_merged_at = NULL WHERE plan_id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("finish_merged_at");
  });

  test("a missing branch-deleted time is not landed", async () => {
    const { db } = fixture();
    db.query("UPDATE plan_finish SET finish_branch_deleted_at = NULL WHERE plan_id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("finish_branch_deleted_at");
  });

  test("a plan without a branch is not landed", async () => {
    const { db } = fixture();
    db.query("UPDATE plans SET branch = NULL WHERE id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("branch");
  });

  test("a plan without a base is not landed", async () => {
    const { db } = fixture();
    db.query("UPDATE plans SET base_commit = NULL WHERE id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("base_commit");
  });

  test("a plan with no steps is not landed", async () => {
    const { db } = fixture();
    db.query("DELETE FROM steps WHERE plan_id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("steps");
  });

  test("a stale step is not landed", async () => {
    const { db } = fixture();
    db.query("UPDATE steps SET status = 'stale' WHERE plan_id = ?").run(PLAN);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("step_status:one");
  });

  test("a missing merge event is not landed", async () => {
    const { db } = fixture();
    db.query("DELETE FROM truth_events WHERE event = 'plan.merged'").run();
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("merge_event");
  });

  test("an event without a merge commit is not landed", async () => {
    const { db } = fixture();
    const payload = parseRecord(eventPayload(db).payload_json);
    replaceEventPayload(db, { ...payload, mergeCommit: undefined });
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("merge_event_commit");
  });

  test("an event whose merge commit disagrees with the record is not landed", async () => {
    const { db } = fixture();
    const payload = parseRecord(eventPayload(db).payload_json);
    payload["mergeCommit"] = "other-sha";
    replaceEventPayload(db, payload);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("merge_event_mismatch");
  });

  test("a merge that is not an ancestor of the base is not landed", async () => {
    const { db } = fixture();
    const result = await isPlanLanded(db, fakePorts({ ancestor: false }).ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("merge_not_ancestor");
  });

  test("a local branch that still exists is not landed", async () => {
    const { db } = fixture();
    const result = await isPlanLanded(db, fakePorts({ local: true }).ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("local_branch");
  });

  test("an origin branch that still exists is not landed", async () => {
    const { db } = fixture();
    const result = await isPlanLanded(db, fakePorts({ origin: true }).ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("origin_branch");
  });

  test("an open pull request is not landed", async () => {
    const { db } = fixture();
    const result = await isPlanLanded(
      db,
      fakePorts({ open: { number: 7, url: "https://example.test/pr/7", headSha: HEAD } }).ports,
      PLAN,
    );
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("open_pull_request");
  });

  test("a closed-unmerged pull request is not landed", async () => {
    const { db } = fixture();
    setFinishPr(db, { number: 7, url: "https://example.test/pr/7", headSha: HEAD, state: "closed" });
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("finish_pull_request");
  });

  test("a missing finish pull request with no merged PR is not landed", async () => {
    const { db } = fixture();
    setFinishPr(db, null);
    const result = await isPlanLanded(db, fakePorts().ports, PLAN);
    expect(result.landed).toBe(false);
    expect(result.missing).toContain("pull_request");
  });

  test("a missing finish pull request is landed when a merged PR proves it", async () => {
    const { db } = fixture();
    setFinishPr(db, null);
    const result = await isPlanLanded(
      db,
      fakePorts({ merged: { commit: MERGE, head: HEAD, number: 7, url: "https://example.test/pr/7" } }).ports,
      PLAN,
    );
    expect(result).toEqual({ landed: true, missing: [] });
  });

  test("the legacy null merge commit is reported and not inferred from PR 9", async () => {
    const { db } = fixture();
    db.query("UPDATE plan_finish SET finish_merge_commit = NULL WHERE plan_id = ?").run(PLAN);
    const payload = parseRecord(eventPayload(db).payload_json);
    replaceEventPayload(db, { ...payload, mergeCommit: undefined });
    setFinishPr(db, { number: 9, url: "https://example.test/pr/9", headSha: HEAD, state: "merged" });
    const fake = fakePorts({
      merged: { commit: "228dbc13", head: HEAD, number: 9, url: "https://example.test/pr/9" },
    });
    const result = await isPlanLanded(db, fake.ports, PLAN);
    expect(result).toEqual({ landed: false, missing: ["finish_merge_commit"] });
    expect(fake.calls).toEqual([]);
  });
});
