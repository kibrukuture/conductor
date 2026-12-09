import { describe, expect, test } from "bun:test";
import { frontierInput } from "#src/capabilities/plans/application/graph/graph-frontier-input.ts";
import {
  addEdges,
  createGraph,
  deleteGraph,
  listEdges,
  type PlanEdgeInput,
  releaseClaims,
  reserveClaims,
  validateGraph,
} from "#src/capabilities/plans/application/graph/graph-store.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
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
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("c1", "ws", "s1", "goal", "active", 10, NOW, NOW, NOW);
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("c2", "ws", "s2", "goal", "active", 10, NOW, NOW, NOW);
  for (const planId of ["p1", "p2", "p3"]) {
    db.query(
      "INSERT INTO plans (id, session_id, campaign_id, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(planId, "s1", "c1", planId, planId, "draft", NOW, NOW);
  }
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

describe("validateGraph", () => {
  test("returns a topological order for a valid DAG", () => {
    const result = validateGraph({
      planIds: ["p1", "p2", "p3"],
      edges: [
        { fromPlanId: "p1", toPlanId: "p2", kind: "depends_on" },
        { fromPlanId: "p2", toPlanId: "p3", kind: "depends_on" },
      ],
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect([...result.order].sort()).toEqual(["p1", "p2", "p3"]);
  });

  test("rejects a cycle with the node set", () => {
    const result = validateGraph({
      planIds: ["p1", "p2"],
      edges: [
        { fromPlanId: "p1", toPlanId: "p2", kind: "depends_on" },
        { fromPlanId: "p2", toPlanId: "p1", kind: "depends_on" },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const cycle = result.problems.find((problem) => problem.kind === "cycle");
      expect(cycle).toBeDefined();
      if (cycle) expect([...cycle.planIds].sort()).toEqual(["p1", "p2"]);
    }
  });

  test("rejects a duplicate plan key", () => {
    const result = validateGraph({ planIds: ["p1", "p1"], edges: [] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.some((problem) => problem.kind === "duplicate-plan")).toBe(true);
  });

  test("rejects a duplicate edge", () => {
    const edge: PlanEdgeInput = { fromPlanId: "p1", toPlanId: "p2", kind: "depends_on" };
    const result = validateGraph({ planIds: ["p1", "p2"], edges: [edge, edge] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.some((problem) => problem.kind === "duplicate-edge")).toBe(true);
  });

  test("rejects a missing plan", () => {
    const result = validateGraph({
      planIds: ["p1"],
      edges: [{ fromPlanId: "p1", toPlanId: "missing", kind: "depends_on" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const missing = result.problems.find((problem) => problem.kind === "missing-plan");
      expect(missing?.planIds).toEqual(["missing"]);
    }
  });

  test("rejects a self edge", () => {
    const result = validateGraph({
      planIds: ["p1"],
      edges: [{ fromPlanId: "p1", toPlanId: "p1", kind: "depends_on" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems.some((problem) => problem.kind === "self-edge")).toBe(true);
  });
});

describe("claims", () => {
  test("reserves a free surface and names the holder on conflict", () => {
    const db = openDatabase(":memory:");
    seed(db);

    const first = reserveClaims(db, {
      campaignId: "c1",
      planId: "p1",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });
    expect(first.reserved.length).toBe(1);
    expect(first.conflicts).toEqual([]);

    const second = reserveClaims(db, {
      campaignId: "c1",
      planId: "p2",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });
    expect(second.reserved).toEqual([]);
    expect(second.conflicts[0]?.holderPlanId).toBe("p1");
  });

  test("a repeated claim by the same plan is idempotent", () => {
    const db = openDatabase(":memory:");
    seed(db);
    reserveClaims(db, {
      campaignId: "c1",
      planId: "p1",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });

    const again = reserveClaims(db, {
      campaignId: "c1",
      planId: "p1",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });
    expect(again.reserved).toEqual([]);
    expect(again.conflicts).toEqual([]);
  });

  test("a released claim can be reserved again by the same plan", () => {
    const db = openDatabase(":memory:");
    seed(db);
    reserveClaims(db, {
      campaignId: "c1",
      planId: "p1",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });
    expect(releaseClaims(db, "p1", NOW + 1)).toBe(1);

    const again = reserveClaims(db, {
      campaignId: "c1",
      planId: "p1",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW + 2,
    });
    expect(again.conflicts).toEqual([]);
    expect(again.reserved.length).toBe(1);
    const active = mustExist(
      rowOf<{ n: number }>(
        db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE plan_id = 'p1' AND released_at IS NULL").get(),
      ),
      "row",
    );
    expect(active.n).toBe(1);
  });

  test("release lets the next plan reserve", () => {
    const db = openDatabase(":memory:");
    seed(db);
    reserveClaims(db, {
      campaignId: "c1",
      planId: "p1",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });

    expect(releaseClaims(db, "p1", NOW + 1)).toBe(1);
    const next = reserveClaims(db, {
      campaignId: "c1",
      planId: "p2",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW + 2,
    });
    expect(next.reserved.length).toBe(1);
    expect(next.conflicts).toEqual([]);
    expect(releaseClaims(db, "p1", NOW + 3)).toBe(0);
  });
});

describe("frontierInput", () => {
  test("returns drafts, merged predecessors, claims and edges in order", () => {
    const db = openDatabase(":memory:");
    seed(db);
    createGraph(db, {
      campaignId: "c1",
      edges: [
        { fromPlanId: "p1", toPlanId: "p2", kind: "depends_on" },
        { fromPlanId: "p2", toPlanId: "p3", kind: "depends_on" },
      ],
      now: NOW,
    });
    reserveClaims(db, {
      campaignId: "c1",
      planId: "p1",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });
    appendTruthEvent(db, {
      stepId: null,
      runId: null,
      event: "plan.merged",
      commitSha: "a".repeat(40),
      payload: { planId: "p1" },
      now: NOW,
    });

    const input = frontierInput(db, "c1");
    expect(input.drafts.map((draft) => draft.planId)).toEqual(["p1", "p2", "p3"]);
    expect(input.mergedPlanIds).toEqual(["p1"]);
    expect(input.activeClaims.length).toBe(1);
    expect(input.edges.length).toBe(2);
  });
});

describe("deterministic order", () => {
  test("listEdges orders by from, to and kind", () => {
    const db = openDatabase(":memory:");
    seed(db);
    createGraph(db, {
      campaignId: "c1",
      edges: [
        { fromPlanId: "p2", toPlanId: "p3", kind: "depends_on" },
        { fromPlanId: "p1", toPlanId: "p3", kind: "depends_on" },
        { fromPlanId: "p1", toPlanId: "p2", kind: "depends_on" },
      ],
      now: NOW,
    });

    expect(listEdges(db, "c1").map((edge) => `${edge.fromPlanId}->${edge.toPlanId}`)).toEqual([
      "p1->p2",
      "p1->p3",
      "p2->p3",
    ]);
  });
});
