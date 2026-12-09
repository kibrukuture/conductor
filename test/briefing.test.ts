import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { briefingInput } from "#src/capabilities/plans/application/briefing.ts";
import { publishBriefing, renderBriefing } from "#src/capabilities/plans/application/briefing-render.ts";
import { allocateSeat } from "#src/capabilities/sessions/index.ts";
import { appendTruthEvent } from "#src/capabilities/truth/index.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonRecord, makeCtx, recordsOf, toolResultOf } from "#test/helpers.ts";

// The file covers the briefing contract: every field has a durable source, the
// five questions are answered, the briefing is versioned, and a restart keeps
// the same version.

const NOW = 1_700_000_000_000;
const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const DEADLINE = NOW + 60_000;

function seed(db = openDatabase(":memory:")) {
  db.query(
    "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', '/tmp/ws', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('s1', 'ws', 'opencode', 'rt-1', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, mode, max_plans, plan_count, started_at, deadline_at, created_at, updated_at) VALUES ('c1', 'ws', 's1', 'g', 'active', 'graph', 10, 2, ?, ?, ?, ?)",
  ).run(NOW, DEADLINE, NOW, NOW);
  const insertPlan = (
    id: string,
    status: string,
    extra: { parent?: string; cohort?: string; priority?: number } = {},
  ) => {
    db.query(
      `INSERT INTO plans (id, session_id, campaign_id, title, goal, status, cohort, graph_priority, parent_plan_id, branch, base_commit, final_check_json, created_at, updated_at)
       VALUES (?, 's1', 'c1', ?, 'g', ?, ?, ?, ?, ?, 'base-sha', '[]', ?, ?)`,
    ).run(id, id, status, extra.cohort ?? null, extra.priority ?? 0, extra.parent ?? null, `conductor/${id}`, NOW, NOW);
  };
  insertPlan("p-parent", "done");
  insertPlan("p-main", "active", { parent: "p-parent", cohort: "knowledge", priority: 35 });
  insertPlan("p-pred", "done");
  insertPlan("p-gap", "done");
  insertPlan("p-peer", "active", { cohort: "core" });
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-main', 'p-main', 1, 's1', 's1', 's1', '[{"kind":"command","command":"bun -e 1"}]', '[]', 'ready', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plan_edges (campaign_id, from_plan_id, to_plan_id, kind, created_at) VALUES ('c1', 'p-main', 'p-pred', 'depends_on', ?)",
  ).run(NOW);
  db.query(
    "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES ('cl1', 'p-main', 'c1', 'src/main.ts', 'path', ?)",
  ).run(NOW);
  db.query(
    "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES ('cl2', 'p-peer', 'c1', 'src/peer.ts', 'path', ?)",
  ).run(NOW);
  db.query("INSERT INTO plan_admissions (plan_id, wave_id, admitted_at) VALUES ('p-main', 'w1', ?)").run(NOW);
  db.query(
    "INSERT INTO budgets (id, scope, scope_id, period, max_tokens, max_minutes, max_attempts, max_concurrent, created_at, updated_at) VALUES ('b1', 'day', 'ws', ?, 1000, 60, 10, 2, ?, ?)",
  ).run(new Date(NOW).toISOString().slice(0, 10), NOW, NOW);
  appendTruthEvent(db, { stepId: null, runId: null, event: "plan.merged", payload: { planId: "p-pred" }, now: NOW });
  appendTruthEvent(db, { stepId: null, runId: null, event: "plan.merged", payload: { planId: "p-parent" }, now: NOW });
  return db;
}

describe("the briefing query", () => {
  test("every field has a durable source", () => {
    const db = seed();
    const briefing = briefingInput({ db, config: DEFAULT_CONFIG, now: NOW }, "p-main");

    expect(briefing?.lineage).toEqual({
      planId: "p-main",
      parentPlanId: "p-parent",
      parentStepId: null,
      campaignId: "c1",
      campaignMode: "graph",
      ancestors: ["p-parent"],
    });
    expect(briefing?.admission).toEqual({
      waveId: "w1",
      predecessors: ["p-pred"],
      claims: [{ surface: "src/main.ts", kind: "path" }],
    });
    expect(briefing?.settled.mergedPlanIds).toEqual(["p-parent", "p-pred"]);
    expect(briefing?.settled.finishGapPlanIds).toEqual(["p-gap"]);
    expect(briefing?.peers).toEqual([{ planId: "p-peer", status: "active", claims: ["src/peer.ts"] }]);
    expect(briefing?.acceptance.steps).toEqual([{ key: "s1", acceptance: [{ kind: "command", command: "bun -e 1" }] }]);
    expect(briefing?.acceptance.finalCheck).toEqual([]);
    expect(briefing?.budget).toMatchObject({ planCount: 2, maxPlans: 10, dayTokens: 1000, dayConcurrent: 2 });
    expect(briefing?.deadline).toEqual({ at: DEADLINE, remainingMs: 60_000 });
    expect(briefing?.repo).toEqual({ workspaceRoot: "/tmp/ws", branch: "conductor/p-main", baseCommit: "base-sha" });
    expect(briefing?.verification.repoGateCommand).toBe(DEFAULT_CONFIG.policy.repoGateCommand);
    expect(briefing?.graph).toEqual({
      cohort: "knowledge",
      priority: 35,
      depth: 1,
      predecessors: ["p-pred"],
      successors: [],
    });
  });

  test("an unknown plan has no briefing", () => {
    const db = seed();
    expect(briefingInput({ db, config: DEFAULT_CONFIG, now: NOW }, "missing")).toBeNull();
  });
});

describe("the briefing render", () => {
  test("starts with the contract and answers the five questions", () => {
    const db = seed();
    const briefing = mustExist(briefingInput({ db, config: DEFAULT_CONFIG, now: NOW }, "p-main"), "briefing");
    const text = renderBriefing(briefing);

    expect(text.startsWith("Contract: p-main")).toBe(true);
    expect(text.startsWith("#")).toBe(false);
    expect(text).toContain("Where am I");
    expect(text).toContain("What is mine");
    expect(text).toContain("What is done");
    expect(text).toContain("Who else is working");
    expect(text).toContain("How to report");
    expect(text).toContain("src/main.ts");
  });

  test("a new seat receives the briefing before the work prompt", async () => {
    const ctx = makeCtx({ attach: true });
    const captured: { title: string | undefined; message: string | undefined }[] = [];
    const original = ctx.runtime.createSession.bind(ctx.runtime);
    ctx.runtime.createSession = (workspace, seed) => {
      captured.push({ title: seed?.title, message: seed?.message });
      return original(workspace, seed);
    };
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "seed",
      goal: "goal",
      contractKey: "seed-contract",
      steps: [
        {
          key: "s1",
          title: "s1",
          description: "s1",
          acceptance: [{ kind: "command", command: "bun -e 'process.exit(0)'" }],
        },
      ],
    });

    await allocateSeat(ctx.conductor, plan.id);

    expect(captured.length).toBe(1);
    expect(captured[0]?.title).toBe("Contract: seed-contract");
    expect(captured[0]?.message).toContain("Contract: seed");
    expect(captured[0]?.message).toContain("Where am I");
    expect(captured[0]?.message).not.toMatch(/^#/);

    const persisted = mustExist(
      rowOf<{ version: number; claim: string }>(
        ctx.db.query("SELECT version, claim FROM facts WHERE author = 'briefing' AND subject = ?").get(plan.id),
      ),
      "fact",
    );
    expect(persisted).toEqual({ version: 1, claim: mustExist(captured[0]?.message, "message") });
  });
});

describe("the briefing version", () => {
  test("a restart keeps the version and a change appends a new one", () => {
    const db = seed();
    const first = publishBriefing({ db, config: DEFAULT_CONFIG, now: NOW }, "p-main");
    expect(first?.version).toBe(1);

    const again = publishBriefing({ db, config: DEFAULT_CONFIG, now: NOW + 1 }, "p-main");
    expect(again?.version).toBe(1);
    expect(again?.text).toBe(first?.text);

    db.query(
      "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES ('cl3', 'p-peer', 'c1', 'src/peer2.ts', 'path', ?)",
    ).run(NOW);
    const next = publishBriefing({ db, config: DEFAULT_CONFIG, now: NOW + 2 }, "p-main");
    expect(next?.version).toBe(2);

    const versions = db
      .query("SELECT version FROM facts WHERE author = 'briefing' AND subject = 'p-main' ORDER BY version")
      .all();
    expect(versions).toEqual([{ version: 1 }, { version: 2 }]);
  });
});

describe("the five questions", () => {
  test("each answer comes from a row, not a guess", () => {
    const db = seed();
    const briefing = mustExist(briefingInput({ db, config: DEFAULT_CONFIG, now: NOW }, "p-main"), "briefing");
    const text = renderBriefing(briefing);

    expect(text).toContain("Where am I: plan p-main, campaign c1, cohort knowledge, depth 1");
    expect(text).toContain("What is mine: steps s1; claims src/main.ts");
    expect(text).toContain("What is done: merged p-parent, p-pred; finish gaps p-gap");
    expect(text).toContain("Who else is working: p-peer (active: src/peer.ts)");
    expect(text).toContain("How to report: publish a fact with the acceptance result and its evidence");
  });

  test("the seat can report through the fact tool", async () => {
    const ctx = makeCtx({ attach: true });
    const published = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "conductor_fact_publish",
        arguments: { author: "seat", scope: "node", subject: "acceptance", claim: "s1 passed" },
      },
    });
    const publishResult = toolResultOf(published);
    expect(publishResult.isError).toBe(false);
    expect(jsonRecord(mustExist(publishResult.content[0], "content").text)["claim"]).toBe("s1 passed");

    const listed = await handleMcpMessage(ctx.conductor, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "conductor_fact_list", arguments: { scope: "node" } },
    });
    const listResult = toolResultOf(listed);
    const facts = recordsOf(JSON.parse(mustExist(listResult.content[0], "content").text));
    expect(facts.length).toBe(1);
    expect(facts[0]?.["author"]).toBe("seat");
  });
});

describe("the briefing restart", () => {
  test("reopening the database keeps the same version", () => {
    const root = mkdtempSync(join(tmpdir(), "conductor-briefing-"));
    createdRoots.push(root);
    const path = join(root, "conductor.db");
    const db = seed(openDatabase(path));
    const first = publishBriefing({ db, config: DEFAULT_CONFIG, now: NOW }, "p-main");
    db.close();

    const reopened = openDatabase(path);
    const again = publishBriefing({ db: reopened, config: DEFAULT_CONFIG, now: NOW + 1 }, "p-main");
    expect(again?.version).toBe(first?.version);
    expect(again?.text).toBe(first?.text);
    expect(
      reopened.query("SELECT COUNT(*) AS n FROM facts WHERE author = 'briefing' AND subject = 'p-main'").get(),
    ).toEqual({ n: 1 });
    reopened.close();
  });
});
