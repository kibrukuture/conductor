import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleMcpMessage } from "#src/app/mcp.ts";
import { CHECKER_VERSION } from "#src/capabilities/enforcement/index.ts";
import { briefingInput } from "#src/capabilities/plans/application/briefing.ts";
import { publishBriefing, renderBriefing } from "#src/capabilities/plans/application/briefing-render.ts";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { jsonRecord, recordsOf, toolResultOf } from "#test/checked-reads.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

// The briefing contract: every field has a durable source and the rendered
// text is versioned, so a restart keeps the same version.

const NOW = 1_700_000_000_000;
const createdRoots: string[] = [];

afterEach(() => {
  for (const root of createdRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function seed(db = openDatabase(":memory:")) {
  db.query(
    "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', '/tmp/ws', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('s1', 'ws', 'opencode', 'rt-1', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, title, goal, status, branch, base_commit, final_check_json, created_at, updated_at)
     VALUES ('p-main', 's1', 'Main plan', 'g', 'active', 'conductor/p-main', 'base-sha', '[]', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, created_at, updated_at)
     VALUES ('st-main', 'p-main', 1, 's1', 's1', 's1', '[{"kind":"command","command":"bun -e 1"}]', '[]', 'ready', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO budgets (id, scope, scope_id, period, max_tokens, max_minutes, max_attempts, max_concurrent, created_at, updated_at) VALUES ('b1', 'day', 'ws', ?, 1000, 60, 10, 2, ?, ?)",
  ).run(new Date(NOW).toISOString().slice(0, 10), NOW, NOW);
  return db;
}

describe("the briefing query", () => {
  test("every field has a durable source", () => {
    const db = seed();
    const briefing = briefingInput({ db, config: DEFAULT_CONFIG, now: NOW }, "p-main");

    expect(briefing?.planId).toBe("p-main");
    expect(briefing?.title).toBe("Main plan");
    expect(briefing?.acceptance.steps).toEqual([{ key: "s1", acceptance: [{ kind: "command", command: "bun -e 1" }] }]);
    expect(briefing?.acceptance.finalCheck).toEqual([]);
    expect(briefing?.budget).toMatchObject({ dayTokens: 1000, dayConcurrent: 2 });
    expect(briefing?.repo).toEqual({ workspaceRoot: "/tmp/ws", branch: "conductor/p-main", baseCommit: "base-sha" });
    expect(briefing?.verification.checker).toBe(CHECKER_VERSION);
  });

  test("an unknown plan has no briefing", () => {
    const db = seed();
    expect(briefingInput({ db, config: DEFAULT_CONFIG, now: NOW }, "missing")).toBeNull();
  });
});

describe("the briefing render", () => {
  test("names the plan and its acceptance", () => {
    const db = seed();
    const briefing = mustExist(briefingInput({ db, config: DEFAULT_CONFIG, now: NOW }, "p-main"), "briefing");
    const text = renderBriefing(briefing);

    expect(text.startsWith("Plan: Main plan")).toBe(true);
    expect(text).toContain("Plan id: p-main");
    expect(text).toContain("Acceptance: steps s1");
    expect(text).toContain("conductor/p-main");
    expect(text.startsWith("#")).toBe(false);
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

    db.query("UPDATE plans SET title = 'Renamed plan', updated_at = ? WHERE id = 'p-main'").run(NOW + 2);
    const next = publishBriefing({ db, config: DEFAULT_CONFIG, now: NOW + 2 }, "p-main");
    expect(next?.version).toBe(2);

    const versions = db
      .query("SELECT version FROM facts WHERE author = 'briefing' AND subject = 'p-main' ORDER BY version")
      .all();
    expect(versions).toEqual([{ version: 1 }, { version: 2 }]);
  });
});

describe("the facts tool", () => {
  test("a plan can report through the fact tool", async () => {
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
