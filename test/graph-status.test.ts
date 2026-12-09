import { describe, expect, test } from "bun:test";
import { runCli } from "#src/app/cli/run.ts";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { createGraph, reserveClaims } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { graphStatus } from "#src/engine/graph-status.ts";
import { parseJson } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonRecord, listIn, makeCtx, recordIn, recordsOf, toolResultOf } from "#test/helpers.ts";

// The file covers the graph status contract: the status shape, the command line,
// the tool surface, the 500-draft pagination and the agreement between them.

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

describe("campaign graph", () => {
  test("the command line agrees with the status view", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    ctx.db.query("UPDATE campaigns SET mode = 'graph' WHERE id = ?").run(campaign.id);
    const makePlan = (key: string) =>
      ctx.conductor.createPlan({
        sessionId: ctx.sessionId,
        title: key,
        goal: key,
        steps: [
          {
            key: "s1",
            title: "s1",
            description: "s1",
            acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
          },
        ],
        campaignId: campaign.id,
        contractKey: key,
        surfaces: [`src/${key}.ts`],
      });
    const a = makePlan("a");
    const b = makePlan("b");
    const c = makePlan("c");
    createGraph(ctx.db, {
      campaignId: campaign.id,
      edges: [{ fromPlanId: b.id, toPlanId: a.id, kind: "depends_on" }],
      now: ctx.clock.now(),
    });
    reserveClaims(ctx.db, {
      campaignId: campaign.id,
      planId: a.id,
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: ctx.clock.now(),
    });

    const output: string[] = [];
    const code = await runCli(["campaign", "graph", "status", "--campaign", campaign.id], {
      conductor: ctx.conductor,
      db: ctx.db,
      config: ctx.conductor.config,
      out: (text) => output.push(text),
      err: (text) => output.push(text),
    });

    expect(code).toBe(0);
    const view = jsonRecord(output.join(""));
    const status = graphStatus(ctx.db, ctx.workspaceId, ctx.conductor.config.seats);
    const planIds = [a.id, b.id, c.id];
    expect(listIn(view, "frontier")).toEqual(status.frontierPlanIds.filter((id) => planIds.includes(id)));
    expect(listIn(view, "claims")).toEqual([{ planId: a.id, surface: "src/a.ts" }]);
    expect(recordIn(view, "status")).toEqual(parseJson<Record<string, unknown>>(JSON.stringify(status), {}));
  });
});

describe("the graph tools", () => {
  test("list, admit, defer and claims over the tool surface", async () => {
    const ctx = makeCtx({ attach: true });
    const campaign = ctx.conductor.startCampaign({
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      goal: "g",
      maxPlans: 10,
    });
    ctx.db.query("UPDATE campaigns SET mode = 'graph' WHERE id = ?").run(campaign.id);
    const makePlan = (key: string) =>
      ctx.conductor.createPlan({
        sessionId: ctx.sessionId,
        title: key,
        goal: key,
        steps: [
          {
            key: "s1",
            title: "s1",
            description: "s1",
            acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
          },
        ],
        campaignId: campaign.id,
        contractKey: key,
        surfaces: [`src/${key}.ts`],
      });
    const a = makePlan("a");
    const b = makePlan("b");
    const c = makePlan("c");
    createGraph(ctx.db, {
      campaignId: campaign.id,
      edges: [{ fromPlanId: b.id, toPlanId: a.id, kind: "depends_on" }],
      now: ctx.clock.now(),
    });
    reserveClaims(ctx.db, {
      campaignId: campaign.id,
      planId: a.id,
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: ctx.clock.now(),
    });

    const call = (name: string, args: Record<string, unknown>) =>
      handleMcpMessage(ctx.conductor, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });

    const listed = toolResultOf(await call("conductor_graph_list", { campaignId: campaign.id }));
    expect(listed.isError).toBe(false);
    const view = jsonRecord(mustText(listed));
    expect(listIn(view, "frontier")).toContain(c.id);
    const status = graphStatus(ctx.db, ctx.workspaceId, ctx.conductor.config.seats);
    expect(recordIn(view, "status")).toEqual(parseJson<Record<string, unknown>>(JSON.stringify(status), {}));

    const claimsReply = toolResultOf(await call("conductor_graph_claims", { campaignId: campaign.id }));
    expect(claimsReply.isError).toBe(false);
    const claims = recordsOf(JSON.parse(mustText(claimsReply)));
    expect(claims.some((claim) => claim["planId"] === a.id && claim["surface"] === "src/a.ts")).toBe(true);

    const admitted = toolResultOf(await call("conductor_graph_admit", { campaignId: campaign.id, planId: c.id }));
    expect(admitted.isError).toBe(false);
    const admittedFact = jsonRecord(mustText(admitted));
    expect(admittedFact["status"]).toBe("active");
    expect(admittedFact["reserved"]).toBe(1);

    const deferred = toolResultOf(await call("conductor_graph_defer", { planId: b.id, reason: "wait for a" }));
    expect(deferred.isError).toBe(false);
    expect(graphStatus(ctx.db, ctx.workspaceId, ctx.conductor.config.seats).deferredPlanIds).toContain(b.id);

    const missingReason = toolResultOf(await call("conductor_graph_defer", { planId: b.id }));
    expect(missingReason.isError).toBe(true);
    const missingCampaign = toolResultOf(await call("conductor_graph_list", { campaignId: "missing" }));
    expect(missingCampaign.isError).toBe(true);
  });
});

function mustText(result: ReturnType<typeof toolResultOf>): string {
  const content = result.content[0];
  if (!content) throw new Error("the tool returned no content");
  return content.text;
}

describe("draft pagination", () => {
  test("500 drafts render grouped by cohort without truncation", () => {
    const db = openDatabase(":memory:");
    db.query(
      "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', '/tmp/ws', ?, ?)",
    ).run(NOW, NOW);
    db.query(
      "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('s1', 'ws', 'opencode', 'rt-1', ?, ?)",
    ).run(NOW, NOW);
    for (let index = 0; index < 500; index++) {
      const cohort = index < 250 ? "core" : "knowledge";
      db.query(
        "INSERT INTO plans (id, session_id, title, goal, status, cohort, created_at, updated_at) VALUES (?, 's1', ?, 'g', 'draft', ?, ?, ?)",
      ).run(`d${index}`, `d${index}`, cohort, NOW + index, NOW + index);
    }

    const status = graphStatus(db, "ws", { maxActiveSeats: 4, cohortQuota: 2 });

    expect(status.drafts.total).toBe(500);
    expect(status.drafts.groups.map((group) => group.cohort)).toEqual(["core", "knowledge"]);
    expect(status.drafts.groups.map((group) => group.planIds.length)).toEqual([250, 250]);
    expect(new Set(status.drafts.groups.flatMap((group) => group.planIds)).size).toBe(500);
    expect(status.draftPlanIds.length).toBe(500);
  });
});
