import { describe, expect, test } from "bun:test";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { graphStatus } from "#src/engine/graph-status.ts";
import { openDatabase } from "#src/shared/db.ts";
import { listIn, makeCtx, recordIn } from "#test/helpers.ts";

const NOW = 1_700_000_000_000;

function seed() {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', '/tmp/ws', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('s1', 'ws', 'opencode', 'rt-1', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, mode, max_plans, plan_count, started_at, created_at, updated_at) VALUES ('c1', 'ws', 's1', 'g', 'active', 'graph', 10, 0, ?, ?, ?)",
  ).run(NOW, NOW, NOW);
  const insertPlan = (id: string, status: string, surface: string, createdAt: number) => {
    db.query(
      "INSERT INTO plans (id, session_id, campaign_id, title, goal, status, surfaces_json, created_at, updated_at) VALUES (?, 's1', 'c1', ?, 'g', ?, ?, ?, ?)",
    ).run(id, id, status, JSON.stringify([surface]), createdAt, createdAt);
  };
  insertPlan("p-active", "active", "src/a.ts", NOW);
  insertPlan("p-blocked", "blocked", "src/b.ts", NOW + 1);
  insertPlan("p-draft", "draft", "src/a.ts", NOW + 2);
  insertPlan("p-deferred", "draft", "src/d.ts", NOW + 3);
  insertPlan("p-frontier", "draft", "src/f.ts", NOW + 4);
  insertPlan("p-merged", "done", "src/m.ts", NOW + 5);
  db.query(
    "INSERT INTO plan_edges (campaign_id, from_plan_id, to_plan_id, kind, created_at) VALUES ('c1', 'p-frontier', 'p-merged', 'depends_on', ?)",
  ).run(NOW);
  db.query(
    "INSERT INTO plan_edges (campaign_id, from_plan_id, to_plan_id, kind, created_at) VALUES ('c1', 'p-deferred', 'p-blocked', 'depends_on', ?)",
  ).run(NOW);
  db.query(
    "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES ('cl1', 'p-active', 'c1', 'src/a.ts', 'path', ?)",
  ).run(NOW);
  db.query(
    "INSERT INTO steward_deferrals (plan_id, workspace_id, deferred_by, reason, deferred_at, created_at, updated_at) VALUES ('p-deferred', 'ws', 'owner', 'wait', ?, ?, ?)",
  ).run(NOW, NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st1', 'p-active', 1, 's1', 's1', 's1', '[]', '[]', 'running', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO seats (id, plan_id, session_id, cohort, status, runtime, runtime_session_id, created_at, updated_at)
     VALUES ('seat1', 'p-active', 's1', 'core', 'active', 'opencode', 'rt-1', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at) VALUES ('r1', 'st1', 's1', 1, 'running', ?, ?)",
  ).run(NOW, NOW);
  appendTruthEvent(db, { stepId: null, runId: null, event: "plan.merged", payload: { planId: "p-merged" }, now: NOW });
  return db;
}

describe("graphStatus", () => {
  test("reports active, frontier, blocked, deferred, drafts, claims and quotas", () => {
    const db = seed();
    const status = graphStatus(db, "ws", { maxActiveSeats: 4, cohortQuota: 2 });

    expect(status.activePlanIds).toEqual(["p-active"]);
    expect(status.blockedPlanIds).toEqual(["p-blocked"]);
    expect(status.deferredPlanIds).toEqual(["p-deferred"]);
    expect(status.draftPlanIds).toEqual(["p-draft", "p-deferred", "p-frontier"]);
    expect(status.frontierPlanIds).toEqual(["p-frontier"]);
    expect(status.claims).toEqual([{ planId: "p-active", surface: "src/a.ts" }]);
    expect(status.quotas).toEqual({
      workspace: { used: 1, max: 4 },
      cohorts: [{ cohort: "core", used: 1, max: 2 }],
    });
  });

  test("the one status view carries the same graph counts", async () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "graph",
      goal: "g",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
    });
    const submitted = ctx.conductor.submitPlan(plan.id);
    if (submitted.approval) await ctx.conductor.decide(submitted.approval.id, "approved", "tester");
    const view = ctx.conductor.status();
    const graph = recordIn(view, "graphStatus");
    expect(listIn(graph, "activePlanIds")).toContain(plan.id);
    expect(recordIn(graph, "quotas")).toBeDefined();
  });
});
