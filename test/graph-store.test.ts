import { describe, expect, test } from "bun:test";
import {
  addEdges,
  createGraph,
  deleteGraph,
  listEdges,
  type PlanEdgeInput,
} from "#src/capabilities/plans/application/graph-store.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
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
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("s2", "ws", "opencode", "rt-2", NOW, NOW);
  for (const planId of ["p1", "p2", "p3"]) {
    db.query(
      "INSERT INTO plans (id, session_id, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(planId, "s1", planId, planId, "draft", NOW, NOW);
  }
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("c1", "ws", "s1", "goal", "active", 10, NOW, NOW, NOW);
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("c2", "ws", "s2", "goal", "active", 10, NOW, NOW, NOW);
}

const EDGES: PlanEdgeInput[] = [{ fromPlanId: "p1", toPlanId: "p2", kind: "depends_on" }];

describe("graph-store", () => {
  test("createGraph inserts the edges and lists them", () => {
    const db = openDatabase(":memory:");
    seed(db);

    const created = createGraph(db, { campaignId: "c1", edges: EDGES, now: NOW });
    expect(created).toEqual([
      { campaignId: "c1", fromPlanId: "p1", toPlanId: "p2", kind: "depends_on", createdAt: NOW },
    ]);
    expect(listEdges(db, "c1")).toEqual(created);
  });

  test("a duplicate edge is a no-op", () => {
    const db = openDatabase(":memory:");
    seed(db);

    expect(addEdges(db, { campaignId: "c1", edges: EDGES, now: NOW })).toBe(1);
    expect(addEdges(db, { campaignId: "c1", edges: EDGES, now: NOW })).toBe(0);
    const count = mustExist(
      rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plan_edges WHERE campaign_id = 'c1'").get()),
      "row",
    );
    expect(count.n).toBe(1);
  });

  test("deleteGraph removes only its campaign", () => {
    const db = openDatabase(":memory:");
    seed(db);
    createGraph(db, { campaignId: "c1", edges: EDGES, now: NOW });
    createGraph(db, {
      campaignId: "c2",
      edges: [{ fromPlanId: "p1", toPlanId: "p3", kind: "supersedes" }],
      now: NOW,
    });

    expect(deleteGraph(db, "c1")).toBe(1);
    expect(listEdges(db, "c1")).toEqual([]);
    expect(listEdges(db, "c2").length).toBe(1);
  });

  test("a failing edge rolls back the whole graph", () => {
    const db = openDatabase(":memory:");
    seed(db);

    expect(() =>
      createGraph(db, {
        campaignId: "c1",
        edges: [...EDGES, { fromPlanId: "missing", toPlanId: "p2", kind: "depends_on" }],
        now: NOW,
      }),
    ).toThrow();
    expect(listEdges(db, "c1")).toEqual([]);
  });
});
