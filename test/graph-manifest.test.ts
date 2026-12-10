import { describe, expect, test } from "bun:test";
import { handleMcpMessage } from "#src/app/mcp.ts";
import {
  createManifest,
  type ManifestPlan,
  type ProgramManifest,
  parseManifest,
} from "#src/capabilities/plans/application/graph/graph-manifest.ts";
import { createProgram, manifestHash } from "#src/capabilities/plans/application/graph/graph-program.ts";
import { listEdges } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { jsonRecord, listIn, makeCtx, recordIn, textIn, toolResultOf } from "#test/helpers.ts";

const PLAN_A: ManifestPlan = {
  key: "a",
  title: "A",
  goal: "a",
  cohort: "core",
  isolation: "own-worktree" as const,
  priority: 1,
  dependsOnPlans: [],
  surfaces: ["src/a.ts"],
  steps: [
    {
      key: "s1",
      title: "s1",
      description: "s1",
      acceptance: [{ kind: "command" as const, command: "bun test test/a.test.ts" }],
    },
  ],
};

const PLAN_B: ManifestPlan = {
  key: "b",
  title: "B",
  goal: "b",
  cohort: "core",
  isolation: "own-worktree" as const,
  priority: 2,
  dependsOnPlans: ["a"],
  surfaces: ["src/b.ts"],
  steps: [
    {
      key: "s1",
      title: "s1",
      description: "s1",
      acceptance: [{ kind: "command" as const, command: "bun test test/b.test.ts" }],
    },
  ],
};

const VALID: ProgramManifest = {
  program: "test",
  goal: "test",
  plans: [PLAN_A, PLAN_B],
};

function manifestWith(plans: ProgramManifest["plans"]): ProgramManifest {
  return { ...VALID, plans };
}

function kinds(input: unknown): string[] {
  const result = parseManifest(input);
  return result.ok ? [] : result.problems.map((problem) => problem.kind);
}

describe("parseManifest", () => {
  test("accepts a valid manifest", () => {
    expect(parseManifest(VALID).ok).toBe(true);
  });

  test("rejects a duplicate plan key", () => {
    expect(kinds(manifestWith([PLAN_A, { ...PLAN_B, key: "a" }]))).toContain("duplicate-key");
  });

  test("rejects a missing dependency", () => {
    expect(kinds(manifestWith([PLAN_A, { ...PLAN_B, dependsOnPlans: ["missing"] }]))).toContain("missing-dependency");
  });

  test("rejects a cycle", () => {
    expect(
      kinds(
        manifestWith([
          { ...PLAN_A, dependsOnPlans: ["b"] },
          { ...PLAN_B, dependsOnPlans: ["a"] },
        ]),
      ),
    ).toContain("cycle");
  });

  test("rejects a plan with no steps", () => {
    expect(kinds(manifestWith([{ ...PLAN_A, steps: [] }, PLAN_B]))).toContain("no-steps");
  });

  test("rejects a step with no strong acceptance", () => {
    const weak = mustExist(PLAN_A.steps[0], "PLAN_A.steps[0]");
    const plan = {
      ...PLAN_A,
      steps: [{ ...weak, acceptance: [{ kind: "command" as const, command: "grep foo src/a.ts" }] }],
    };
    expect(kinds(manifestWith([plan, PLAN_B]))).toContain("weak-acceptance");
  });

  test("rejects two plans that share a surface without an edge", () => {
    expect(kinds(manifestWith([PLAN_A, { ...PLAN_B, dependsOnPlans: [], surfaces: ["src/a.ts"] }]))).toContain(
      "same-surface",
    );
  });

  test("rejects an outcome that names live state without a live criterion", () => {
    const plan = { ...PLAN_A, outcome: "writes the edges and claims" };
    expect(kinds(manifestWith([plan, PLAN_B]))).toContain("missing-live");
  });

  test("accepts an outcome that names live state with a sql criterion", () => {
    const plan = {
      ...PLAN_A,
      outcome: "writes the edges and claims",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [
            { kind: "command" as const, command: "bun test test/a.test.ts" },
            { kind: "sql" as const, query: "SELECT COUNT(*) AS n FROM plan_edges", expected: 1 },
          ],
        },
      ],
    };
    expect(parseManifest(manifestWith([plan, PLAN_B])).ok).toBe(true);
  });

  test("rejects a malformed manifest", () => {
    expect(kinds({})).toContain("shape");
  });
});

const NOW = 1_700_000_000_000;

function seedCampaign(ctx: ReturnType<typeof makeCtx>, campaignId: string): void {
  ctx.db
    .query(
      "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(campaignId, ctx.workspaceId, ctx.sessionId, "goal", "active", 1000, NOW, NOW, NOW);
}

function bulkManifest(count: number): ProgramManifest {
  return {
    program: "bulk",
    goal: "bulk",
    plans: Array.from({ length: count }, (_, index) => ({
      key: `p${index}`,
      title: `P${index}`,
      goal: `P${index}`,
      cohort: "core",
      isolation: "own-worktree" as const,
      priority: index,
      dependsOnPlans: [],
      surfaces: [`src/p${index}.ts`],
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command" as const, command: `bun test test/p${index}.test.ts` }],
        },
      ],
    })),
  };
}

describe("createManifest", () => {
  test("creates 50 drafts, none active, and is idempotent by contract key", () => {
    const ctx = makeCtx({ attach: true });
    seedCampaign(ctx, "c1");

    const first = createManifest(ctx.conductor, {
      campaignId: "c1",
      sessionId: ctx.sessionId,
      manifest: bulkManifest(50),
    });
    expect(first.created.length).toBe(50);
    expect(first.skipped).toEqual([]);

    const count = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM plans WHERE campaign_id = 'c1'").get()),
      "row",
    );
    expect(count.n).toBe(50);
    const active = mustExist(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM plans WHERE campaign_id = 'c1' AND status = 'active'").get(),
      ),
      "row",
    );
    expect(active.n).toBe(0);

    const second = createManifest(ctx.conductor, {
      campaignId: "c1",
      sessionId: ctx.sessionId,
      manifest: bulkManifest(50),
    });
    expect(second.created).toEqual([]);
    expect(second.skipped.length).toBe(50);
    const after = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM plans WHERE campaign_id = 'c1'").get()),
      "row",
    );
    expect(after.n).toBe(50);
  }, 30000);

  test("creates 500 drafts with no cap", () => {
    const ctx = makeCtx({ attach: true });
    seedCampaign(ctx, "c1");
    const result = createManifest(ctx.conductor, {
      campaignId: "c1",
      sessionId: ctx.sessionId,
      manifest: bulkManifest(500),
    });
    expect(result.created.length).toBe(500);
    const count = mustExist(
      rowOf<{ n: number }>(ctx.db.query("SELECT COUNT(*) AS n FROM plans WHERE campaign_id = 'c1'").get()),
      "row",
    );
    expect(count.n).toBe(500);
    const active = mustExist(
      rowOf<{ n: number }>(
        ctx.db.query("SELECT COUNT(*) AS n FROM plans WHERE campaign_id = 'c1' AND status = 'active'").get(),
      ),
      "row",
    );
    expect(active.n).toBe(0);
  }, 60000);

  test("writes the dependency edges", () => {
    const ctx = makeCtx({ attach: true });
    seedCampaign(ctx, "c1");
    const result = createManifest(ctx.conductor, {
      campaignId: "c1",
      sessionId: ctx.sessionId,
      manifest: VALID,
    });
    expect(result.created.length).toBe(2);
    const edges = listEdges(ctx.db, "c1");
    expect(edges.length).toBe(1);
    expect(edges[0]?.fromPlanId).toBe(mustExist(result.created[1], "result.created[1]").planId);
    expect(edges[0]?.toPlanId).toBe(mustExist(result.created[0], "result.created[0]").planId);
  }, 30000);
});

describe("graph tools", () => {
  test("create and list call the same application functions", async () => {
    const ctx = makeCtx({ attach: true });
    seedCampaign(ctx, "c1");

    const createResponse = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_graph_create",
        arguments: { campaignId: "c1", manifest: VALID },
      },
    });
    const createResult = toolResultOf(createResponse?.result);
    expect(createResult.isError).toBe(false);
    const created = jsonRecord(textIn(mustExist(createResult.content[0], "createResult.content[0]"), "text"));
    expect(listIn(created, "created").length).toBe(2);

    const listResponse = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "conductor_graph_list", arguments: { campaignId: "c1" } },
    });
    const listResult = toolResultOf(listResponse?.result);
    expect(listResult.isError).toBe(false);
    const graph = jsonRecord(textIn(mustExist(listResult.content[0], "listResult.content[0]"), "text"));
    const dag = recordIn(graph, "dag");
    expect(listIn(dag, "plans").length).toBe(2);
    expect(listIn(dag, "edges").length).toBe(1);
    expect(listIn(graph, "claims").length).toBe(0);
  });

  test("a cyclic manifest is an error", async () => {
    const ctx = makeCtx({ attach: true });
    seedCampaign(ctx, "c1");
    const cyclic = manifestWith([
      { ...PLAN_A, dependsOnPlans: ["b"] },
      { ...PLAN_B, dependsOnPlans: ["a"] },
    ]);
    const response = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "conductor_graph_create",
        arguments: { campaignId: "c1", manifest: cyclic },
      },
    });
    expect(toolResultOf(response?.result).isError).toBe(true);
  });
});

describe("createProgram", () => {
  function count(ctx: ReturnType<typeof makeCtx>, sql: string, ...args: (string | number)[]): number {
    return mustExist(rowOf<{ n: number }>(ctx.db.query(sql).get(...args)), "count").n;
  }

  test("creates the campaign, plans, edge, claims and manifest hash in one transaction", () => {
    const ctx = makeCtx({ attach: true });
    const result = createProgram(ctx.conductor, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      manifest: VALID,
    });
    expect(result.changed).toBe(true);
    expect(result.created.length).toBe(2);
    expect(result.edges).toBe(1);
    expect(result.claims).toBe(2);
    const campaign = mustExist(
      rowOf<{ mode: string; program: string }>(
        ctx.db.query("SELECT mode, program FROM campaigns WHERE id = ?").get(result.campaignId),
      ),
      "campaign",
    );
    expect(campaign).toEqual({ mode: "graph", program: "test" });
    expect(count(ctx, "SELECT COUNT(*) AS n FROM plans WHERE campaign_id = ?", result.campaignId)).toBe(2);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM plan_edges WHERE campaign_id = ?", result.campaignId)).toBe(1);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM plan_claims WHERE campaign_id = ?", result.campaignId)).toBe(2);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM program_manifests WHERE program = 'test'")).toBe(1);
    const created = count(
      ctx,
      "SELECT COUNT(*) AS n FROM plan_claims WHERE campaign_id = ? AND released_at IS NOT NULL",
      result.campaignId,
    );
    expect(created).toBe(2);
  });

  test("the same hash is a no-op", () => {
    const ctx = makeCtx({ attach: true });
    const first = createProgram(ctx.conductor, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      manifest: VALID,
    });
    const second = createProgram(ctx.conductor, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      manifest: VALID,
    });
    expect(second.changed).toBe(false);
    expect(second.campaignId).toBe(first.campaignId);
    expect(second.hash).toBe(manifestHash(VALID));
    expect(count(ctx, "SELECT COUNT(*) AS n FROM plans WHERE campaign_id = ?", first.campaignId)).toBe(2);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM program_manifests WHERE program = 'test'")).toBe(1);
  });

  test("a different hash is a conflict unless upgraded", () => {
    const ctx = makeCtx({ attach: true });
    createProgram(ctx.conductor, { workspaceId: ctx.workspaceId, sessionId: ctx.sessionId, manifest: VALID });
    const changed = { ...VALID, goal: "changed" };
    expect(() =>
      createProgram(ctx.conductor, { workspaceId: ctx.workspaceId, sessionId: ctx.sessionId, manifest: changed }),
    ).toThrow(/upgrade/);
    const upgraded = createProgram(ctx.conductor, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      manifest: changed,
      upgrade: true,
    });
    expect(upgraded.changed).toBe(true);
    expect(upgraded.version).toBe(2);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM program_manifests WHERE program = 'test'")).toBe(2);
  });

  test("adopts a plan that matches by title instead of duplicating it", () => {
    const ctx = makeCtx({ attach: true });
    const first = createProgram(ctx.conductor, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      manifest: VALID,
    });
    ctx.db.query("UPDATE plans SET contract_key = NULL WHERE campaign_id = ?").run(first.campaignId);
    ctx.db.query("DELETE FROM program_manifests WHERE program = 'test'").run();
    const second = createProgram(ctx.conductor, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      manifest: VALID,
    });
    expect(second.adopted.length).toBe(2);
    expect(second.created).toEqual([]);
    expect(count(ctx, "SELECT COUNT(*) AS n FROM plans WHERE campaign_id = ?", first.campaignId)).toBe(2);
  });
});
