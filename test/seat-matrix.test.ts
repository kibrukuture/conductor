import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { getActiveSeatForPlan, listActiveSeats, releasePlanSeat } from "#src/capabilities/sessions/index.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;
const PLAN_STATUSES = ["draft", "active", "paused", "blocked", "done", "cancelled"] as const;
const SEAT_STATUSES = ["none", "reserved", "launching", "active", "waiting", "released", "quarantined"] as const;
const CASES = 1008;

interface Case {
  readonly plan: (typeof PLAN_STATUSES)[number];
  readonly seat: (typeof SEAT_STATUSES)[number];
  readonly cohort: string;
  readonly hasPath: boolean;
  readonly branch: string | null;
  readonly isAttached: boolean;
}

function buildCase(index: number): Case {
  return {
    plan: PLAN_STATUSES[index % PLAN_STATUSES.length] ?? "active",
    seat: SEAT_STATUSES[Math.floor(index / PLAN_STATUSES.length) % SEAT_STATUSES.length] ?? "none",
    cohort: Math.floor(index / 252) % 2 === 1 ? "secondary" : "default",
    hasPath: Math.floor(index / 126) % 2 === 1,
    branch: [null, "conductor/p", "conductor/other"][Math.floor(index / 42) % 3] ?? null,
    isAttached: Math.floor(index / 504) % 2 === 1,
  };
}

function db(): Database {
  const database = openDatabase(":memory:");
  database
    .query(
      "INSERT INTO workspaces (id,name,root_path,policy_json,created_at,updated_at) VALUES ('w','w','/tmp/w','{}',?,?)",
    )
    .run(NOW, NOW);
  database
    .query(
      "INSERT INTO sessions (id,workspace_id,runtime,runtime_session_id,mode,created_at,updated_at,attached_at) VALUES ('s','w','opencode','rt','auto',?,?,?)",
    )
    .run(NOW, NOW, NOW);
  return database;
}

describe("the seat lifecycle matrix", () => {
  test(`${CASES} distinct states keep liveness and release exact`, () => {
    const seen = new Set<string>();
    for (let index = 0; index < CASES; index++) {
      const item = buildCase(index);
      const hash = `${item.plan}|${item.seat}|${item.cohort}|${item.hasPath}|${item.branch ?? "-"}|${item.isAttached}`;
      expect(seen.has(hash)).toBe(false);
      seen.add(hash);
      const database = db();
      database
        .query(
          "INSERT INTO plans (id,session_id,version,title,goal,status,created_at,updated_at) VALUES ('p','s',1,'t','g',?,?,?)",
        )
        .run(item.plan, NOW, NOW);
      if (item.seat !== "none") {
        database
          .query(
            `INSERT INTO seats (id,plan_id,session_id,cohort,status,branch,base_commit,worktree_path,lease_id,runtime,runtime_session_id,created_at,updated_at,released_at)
             VALUES ('seat','p','s',?,?,?,NULL,?,NULL,'opencode','rt',?,?,?)`,
          )
          .run(
            item.cohort,
            item.seat,
            item.branch ?? "conductor/p",
            item.hasPath ? "/tmp/seat-matrix/work" : null,
            NOW,
            NOW,
            item.seat === "released" || item.seat === "quarantined" ? NOW : null,
          );
      }
      if (item.isAttached) database.query("UPDATE sessions SET attached_at = ? WHERE id='s'").run(NOW);
      else database.query("UPDATE sessions SET attached_at = NULL WHERE id='s'").run();
      const hasSeat = item.seat !== "none";
      const expectsLive = hasSeat && item.seat !== "released" && item.seat !== "quarantined";
      // Liveness is the seat-read contract.
      expect(getActiveSeatForPlan(database, "p") !== null).toBe(expectsLive);
      const live = listActiveSeats(database, "w");
      expect(live.length).toBe(expectsLive ? 1 : 0);
      // Release is idempotent and exact: true only when a live seat exists.
      expect(releasePlanSeat(database, "p", NOW + 1)).toBe(expectsLive);
      expect(getActiveSeatForPlan(database, "p")).toBeNull();
      expect(listActiveSeats(database, "w").length).toBe(0);
      expect(releasePlanSeat(database, "p", NOW + 2)).toBe(false);
    }
    console.log(JSON.stringify({ cases: CASES, unique: new Set(seen).size }));
    expect(new Set(seen).size).toBe(CASES);
  }, 120_000);
});
