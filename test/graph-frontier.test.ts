import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimConflicts, readyDrafts } from "#src/capabilities/plans/application/graph/graph-frontier.ts";
import { frontierInput } from "#src/capabilities/plans/application/graph/graph-frontier-input.ts";
import { createGraph } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

function seed(db: ReturnType<typeof openDatabase>): void {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    "ws",
    "ws",
    "/tmp/ws",
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("s1", "ws", "opencode", "rt-1", NOW, NOW);
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("c1", "ws", "s1", "goal", "active", 10, NOW, NOW, NOW);
  const plans: readonly (readonly [string, string])[] = [
    ["a", "done"],
    ["b", "draft"],
    ["c", "draft"],
  ];
  for (const [planId, status] of plans) {
    db.query(
      "INSERT INTO plans (id, session_id, campaign_id, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(planId, "s1", "c1", planId, planId, status, NOW, NOW);
  }
}

function merge(db: ReturnType<typeof openDatabase>, planId: string): void {
  appendTruthEvent(db, {
    stepId: null,
    runId: null,
    event: "plan.merged",
    commitSha: "a".repeat(40),
    payload: { planId },
    now: NOW,
  });
}

describe("readyDrafts", () => {
  test("a draft waits for the merge event, not the done status", () => {
    const db = openDatabase(":memory:");
    seed(db);
    createGraph(db, {
      campaignId: "c1",
      edges: [{ fromPlanId: "b", toPlanId: "a", kind: "depends_on" }],
      now: NOW,
    });

    const before = frontierInput(db, "c1");
    expect(before.mergedPlanIds).toEqual([]);
    expect(readyDrafts(before).map((draft) => draft.planId)).toEqual(["c"]);

    merge(db, "a");
    const after = frontierInput(db, "c1");
    expect(after.mergedPlanIds).toEqual(["a"]);
    expect(readyDrafts(after).map((draft) => draft.planId)).toEqual(["c", "b"]);
  });

  test("every predecessor must be merged", () => {
    const db = openDatabase(":memory:");
    seed(db);
    createGraph(db, {
      campaignId: "c1",
      edges: [
        { fromPlanId: "b", toPlanId: "a", kind: "depends_on" },
        { fromPlanId: "b", toPlanId: "c", kind: "depends_on" },
      ],
      now: NOW,
    });
    merge(db, "a");
    expect(readyDrafts(frontierInput(db, "c1")).map((draft) => draft.planId)).toEqual(["c"]);

    merge(db, "c");
    expect(readyDrafts(frontierInput(db, "c1")).map((draft) => draft.planId)).toEqual(["c", "b"]);
  });
});

describe("claim conflicts", () => {
  test("a draft is excluded when an active claim holds its surface and the holder is returned", () => {
    const db = openDatabase(":memory:");
    seed(db);
    db.query("UPDATE plans SET surfaces_json = ? WHERE id = 'b'").run('["src/b.ts"]');
    db.query(
      "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("cl1", "c", "c1", "src/b.ts", "path", NOW);

    const input = frontierInput(db, "c1");
    expect(readyDrafts(input).map((draft) => draft.planId)).toEqual(["c"]);
    const conflicts = claimConflicts(input);
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]?.draft.planId).toBe("b");
    expect(conflicts[0]?.surface).toBe("src/b.ts");
    expect(conflicts[0]?.holderPlanId).toBe("c");
  });
});

describe("deterministic order", () => {
  test("two ticks return the same order by priority, depth, created_at and id", () => {
    const db = openDatabase(":memory:");
    seed(db);
    createGraph(db, {
      campaignId: "c1",
      edges: [{ fromPlanId: "b", toPlanId: "a", kind: "depends_on" }],
      now: NOW,
    });
    merge(db, "a");
    db.query(
      "INSERT INTO plans (id, session_id, campaign_id, title, goal, status, graph_priority, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("d", "s1", "c1", "d", "d", "draft", 1, NOW, NOW);
    for (const planId of ["b", "c", "d"]) {
      db.query("UPDATE plans SET graph_priority = 1 WHERE id = ?").run(planId);
    }

    const first = readyDrafts(frontierInput(db, "c1")).map((draft) => draft.planId);
    const second = readyDrafts(frontierInput(db, "c1")).map((draft) => draft.planId);
    expect(first).toEqual(["c", "d", "b"]);
    expect(second).toEqual(first);
  });
});

describe("blocked ancestors", () => {
  test("a blocked plan blocks only its descendants", () => {
    const db = openDatabase(":memory:");
    seed(db);
    db.query("UPDATE plans SET status = 'blocked' WHERE id = 'a'").run();
    db.query(
      "INSERT INTO plans (id, session_id, campaign_id, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("d", "s1", "c1", "d", "d", "draft", NOW, NOW);
    createGraph(db, {
      campaignId: "c1",
      edges: [
        { fromPlanId: "b", toPlanId: "a", kind: "depends_on" },
        { fromPlanId: "d", toPlanId: "b", kind: "depends_on" },
      ],
      now: NOW,
    });

    const input = frontierInput(db, "c1");
    expect(input.blockedPlanIds).toEqual(["a"]);
    expect(readyDrafts(input).map((draft) => draft.planId)).toEqual(["c"]);
  });
});

describe("finish gaps", () => {
  test("a done plan without a merge is a finish gap and its successor waits", () => {
    const db = openDatabase(":memory:");
    seed(db);
    db.query("UPDATE plans SET surfaces_json = ? WHERE id = 'a'").run('["src/a.ts"]');
    createGraph(db, {
      campaignId: "c1",
      edges: [{ fromPlanId: "b", toPlanId: "a", kind: "depends_on" }],
      now: NOW,
    });
    db.query(
      "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("cl1", "a", "c1", "src/a.ts", "path", NOW);

    const before = frontierInput(db, "c1");
    expect(before.finishGaps).toEqual(["a"]);
    expect(before.activeClaims.map((claim) => claim.planId)).toContain("a");
    expect(readyDrafts(before).map((draft) => draft.planId)).toEqual(["c"]);

    merge(db, "a");
    const after = frontierInput(db, "c1");
    expect(after.finishGaps).toEqual([]);
    expect(readyDrafts(after).map((draft) => draft.planId)).toEqual(["c", "b"]);
  });
});

describe("restart stability", () => {
  test("the order is identical after the database is reopened", () => {
    const path = join(mkdtempSync(join(tmpdir(), "conductor-frontier-")), "db.sqlite");
    const db = openDatabase(path);
    seed(db);
    createGraph(db, {
      campaignId: "c1",
      edges: [{ fromPlanId: "b", toPlanId: "a", kind: "depends_on" }],
      now: NOW,
    });
    merge(db, "a");
    db.query(
      "INSERT INTO plans (id, session_id, campaign_id, title, goal, status, graph_priority, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("d", "s1", "c1", "d", "d", "draft", 1, NOW, NOW);
    for (const planId of ["b", "c", "d"]) {
      db.query("UPDATE plans SET graph_priority = 1 WHERE id = ?").run(planId);
    }

    const first = readyDrafts(frontierInput(db, "c1")).map((draft) => draft.planId);
    db.close();

    const reopened = openDatabase(path);
    const second = readyDrafts(frontierInput(reopened, "c1")).map((draft) => draft.planId);
    expect(second).toEqual(first);
    reopened.close();
  });
});
