import { describe, expect, test } from "bun:test";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

function db() {
  const database = openDatabase(":memory:");
  database
    .query(
      "INSERT INTO workspaces (id,name,root_path,policy_json,created_at,updated_at) VALUES ('w','w','/tmp/w','{}',?,?)",
    )
    .run(NOW, NOW);
  database
    .query(
      "INSERT INTO sessions (id,workspace_id,runtime,runtime_session_id,mode,created_at,updated_at) VALUES ('s','w','opencode','rt','auto',?,?)",
    )
    .run(NOW, NOW);
  database
    .query(
      "INSERT INTO plans (id,session_id,version,title,goal,status,created_at,updated_at) VALUES ('p','s',1,'t','g','active',?,?)",
    )
    .run(NOW, NOW);
  database
    .query(
      "INSERT INTO plans (id,session_id,version,title,goal,status,created_at,updated_at) VALUES ('p2','s',1,'t','g','active',?,?)",
    )
    .run(NOW, NOW);
  return database;
}

function seatSql(
  database: ReturnType<typeof db>,
  id: string,
  plan: string,
  status: string,
  releasedAt: number | null,
  worktree: string | null,
) {
  database
    .query(
      `INSERT INTO seats (id,plan_id,session_id,cohort,status,branch,base_commit,worktree_path,lease_id,runtime,runtime_session_id,created_at,updated_at,released_at)
       VALUES (?, ?, 's', 'default', ?, 'conductor/p', NULL, ?, NULL, 'opencode', 'rt', ?, ?, ?)`,
    )
    .run(id, plan, status, worktree, NOW, NOW, releasedAt);
}

describe("the seat schema invariant", () => {
  test("status and released_at cannot contradict each other", () => {
    const database = db();
    expect(() => seatSql(database, "a", "p", "released", null, null)).toThrow();
    expect(() => seatSql(database, "b", "p", "active", NOW, null)).toThrow();
    expect(() => seatSql(database, "c", "p", "active", null, null)).not.toThrow();
    expect(() => seatSql(database, "d", "p", "released", NOW, null)).not.toThrow();
    expect(() => seatSql(database, "q", "p2", "quarantined", null, null)).not.toThrow();
  });

  test("one live seat per plan and per worktree, released frees the slot", () => {
    const database = db();
    seatSql(database, "a", "p", "active", null, "/tmp/one");
    expect(() => seatSql(database, "b", "p", "waiting", null, "/tmp/two")).toThrow();
    expect(() => seatSql(database, "c", "p2", "active", null, "/tmp/one")).toThrow();
    database.query("UPDATE seats SET status = 'released', released_at = ? WHERE id = 'a'").run(NOW);
    expect(() => seatSql(database, "e", "p", "active", null, "/tmp/three")).not.toThrow();
  });
});
