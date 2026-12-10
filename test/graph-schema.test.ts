import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCampaignRow } from "#src/engine/row-decoders.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { migrate, openDatabase } from "#src/shared/db.ts";
import { MIGRATIONS } from "#src/shared/migrations.ts";

const NOW = 1_700_000_000_000;

function seed(db: Database): void {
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
    "INSERT INTO plans (id, session_id, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("p1", "s1", "one", "one", "draft", NOW, NOW);
  db.query(
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("c1", "ws", "s1", "goal", "active", 10, NOW, NOW, NOW);
}

function secondPlan(db: Database): void {
  db.query(
    "INSERT INTO plans (id, session_id, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("p2", "s1", "two", "two", "draft", NOW, NOW);
}

function campaignMode(db: Database): string {
  const row = mustExist(rowOf<{ mode: string }>(db.query("SELECT mode FROM campaigns WHERE id = 'c1'").get()), "row");
  return row.mode;
}

function planDefaults(db: Database): { cohort: string | null; graph_priority: number; isolation: string } {
  return mustExist(
    rowOf<{ cohort: string | null; graph_priority: number; isolation: string }>(
      db.query("SELECT cohort, graph_priority, isolation FROM plans WHERE id = 'p1'").get(),
    ),
    "row",
  );
}

describe("migrations 32 to 34: the plan graph, seats and facts", () => {
  test("a fresh database has the columns, the defaults and the tables", () => {
    const db = openDatabase(":memory:");
    seed(db);

    expect(campaignMode(db)).toBe("serial");
    const plan = planDefaults(db);
    expect(plan.cohort).toBeNull();
    expect(plan.graph_priority).toBe(0);
    expect(plan.isolation).toBe("own-worktree");

    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('plan_edges','plan_claims') ORDER BY name",
      )
      .all()
      .map((entry) => entry.name);
    expect(tables).toEqual(["plan_claims", "plan_edges"]);
  });

  test("an existing database at 31 upgrades and keeps its rows", () => {
    const path = join(mkdtempSync(join(tmpdir(), "conductor-schema-")), "db.sqlite");
    const db = new Database(path, { create: true, strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version <= 31),
    );
    seed(db);

    migrate(db, MIGRATIONS);

    expect(campaignMode(db)).toBe("serial");
    const plan = planDefaults(db);
    expect(plan.cohort).toBeNull();
    expect(plan.graph_priority).toBe(0);
    expect(plan.isolation).toBe("own-worktree");
    const plans = mustExist(
      rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plans WHERE id = 'p1'").get()),
      "row",
    );
    expect(plans.n).toBe(1);
    db.close();
  });

  test("an existing campaign reads as serial and keeps its behavior", () => {
    const path = join(mkdtempSync(join(tmpdir(), "conductor-schema-")), "db.sqlite");
    const db = new Database(path, { create: true, strict: true });
    db.exec("PRAGMA foreign_keys = ON;");
    migrate(
      db,
      MIGRATIONS.filter((migration) => migration.version <= 31),
    );
    seed(db);

    const before = mustExist(
      rowOf<{
        status: string;
        max_plans: number;
        plan_count: number;
        started_at: number;
        last_plan_id: string | null;
        stop_reason: string | null;
      }>(
        db
          .query(
            "SELECT status, max_plans, plan_count, started_at, last_plan_id, stop_reason FROM campaigns WHERE id = 'c1'",
          )
          .get(),
      ),
      "row",
    );

    migrate(db, MIGRATIONS);

    const after = mustExist(
      rowOf<{
        mode: string;
        status: string;
        max_plans: number;
        plan_count: number;
        started_at: number;
        last_plan_id: string | null;
        stop_reason: string | null;
      }>(
        db
          .query(
            "SELECT mode, status, max_plans, plan_count, started_at, last_plan_id, stop_reason FROM campaigns WHERE id = 'c1'",
          )
          .get(),
      ),
      "row",
    );
    expect(after.mode).toBe("serial");
    expect(after.status).toBe(before.status);
    expect(after.max_plans).toBe(before.max_plans);
    expect(after.plan_count).toBe(before.plan_count);
    expect(after.started_at).toBe(before.started_at);
    expect(after.last_plan_id).toBe(before.last_plan_id);
    expect(after.stop_reason).toBe(before.stop_reason);

    const decoded = decodeCampaignRow(db.query("SELECT * FROM campaigns WHERE id = 'c1'").get());
    expect(decoded.mode).toBe("serial");
    db.close();
  });

  test("a plan has one active seat and a worktree has one active seat", () => {
    const db = openDatabase(":memory:");
    seed(db);
    secondPlan(db);

    const insertSeat = (id: string, planId: string, worktree: string, status = "active") =>
      db
        .query(
          `INSERT INTO seats (id, plan_id, session_id, cohort, status, branch, base_commit, worktree_path, lease_id,
             runtime, runtime_session_id, created_at, updated_at, released_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          planId,
          "s1",
          "core",
          status,
          `conductor/${planId}`,
          null,
          worktree,
          null,
          "opencode",
          "rt-1",
          NOW,
          NOW,
          null,
        );

    insertSeat("seat1", "p1", "/tmp/w1");
    expect(() => insertSeat("seat2", "p1", "/tmp/w2")).toThrow();

    db.query("UPDATE seats SET status = 'released', released_at = ? WHERE id = 'seat1'").run(NOW);
    insertSeat("seat2", "p1", "/tmp/w2");
    expect(() => insertSeat("seat3", "p2", "/tmp/w2")).toThrow();

    db.query("UPDATE seats SET status = 'released', released_at = ? WHERE id = 'seat2'").run(NOW);
    insertSeat("seat3", "p2", "/tmp/w2");
    db.query("UPDATE seats SET status = 'released', released_at = ? WHERE id = 'seat3'").run(NOW);
    expect(() => insertSeat("seat4", "p2", "/tmp/w3", "bogus")).toThrow();

    const active = mustExist(
      rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM seats WHERE released_at IS NULL").get()),
      "row",
    );
    expect(active.n).toBe(0);
  });

  test("a fact is versioned per author and subject", () => {
    const db = openDatabase(":memory:");
    seed(db);

    const insertFact = (
      id: string,
      author: string,
      subject: string,
      version: number,
      evidence = '{"source":"test"}',
      scope = "node",
    ) =>
      db
        .query(
          `INSERT INTO facts (id, author, scope, subject, claim, evidence_json, confidence, version, supersedes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, author, scope, subject, "claim", evidence, 1, version, null, NOW, NOW);

    insertFact("f1", "agent-a", "api", 1);
    expect(() => insertFact("f2", "agent-a", "api", 1)).toThrow();
    insertFact("f2", "agent-a", "api", 2);
    insertFact("f3", "agent-b", "api", 1);

    expect(() => insertFact("f4", "agent-a", "api", 3, "not-json")).toThrow();
    expect(() => insertFact("f5", "agent-a", "api", 4, '{"ok":true}', "bogus")).toThrow();

    const rows = db
      .query<{ id: string }, []>(
        "SELECT id FROM facts WHERE scope = 'node' AND subject = 'api' ORDER BY author, version",
      )
      .all()
      .map((entry) => entry.id);
    expect(rows).toEqual(["f1", "f2", "f3"]);
  });

  test("an edge is unique and a surface has one active claim", () => {
    const db = openDatabase(":memory:");
    seed(db);
    secondPlan(db);

    db.query(
      "INSERT INTO plan_edges (campaign_id, from_plan_id, to_plan_id, kind, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run("c1", "p1", "p2", "depends_on", NOW);
    expect(() =>
      db
        .query(
          "INSERT INTO plan_edges (campaign_id, from_plan_id, to_plan_id, kind, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("c1", "p1", "p2", "depends_on", NOW),
    ).toThrow();
    expect(() =>
      db
        .query(
          "INSERT INTO plan_edges (campaign_id, from_plan_id, to_plan_id, kind, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("c1", "p1", "p1", "depends_on", NOW),
    ).toThrow();

    db.query(
      "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("cl1", "p1", "c1", "src/a.ts", "path", NOW);
    expect(() =>
      db
        .query(
          "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run("cl2", "p2", "c1", "src/a.ts", "path", NOW),
    ).toThrow();

    db.query("UPDATE plan_claims SET released_at = ? WHERE id = 'cl1'").run(NOW);
    db.query(
      "INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("cl2", "p2", "c1", "src/a.ts", "path", NOW);
    const active = mustExist(
      rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE released_at IS NULL").get()),
      "row",
    );
    expect(active.n).toBe(1);
  });

  test("the graph migrations are appended in order", () => {
    const versions = MIGRATIONS.map((migration) => migration.version);
    expect(versions).toEqual([...versions].sort((left, right) => left - right));
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions).toContain(32);
    expect(versions).toContain(33);
    expect(versions).toContain(34);
  });
});
