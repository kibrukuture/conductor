import { describe, expect, test } from "bun:test";
import { reserveAdmissionClaims } from "#src/capabilities/plans/application/graph/graph-admission.ts";
import { reserveClaims } from "#src/capabilities/plans/application/graph/graph-store.ts";
import { mustExist, row as rowOf } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { errorOf } from "#test/helpers.ts";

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
    "INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("c1", "ws", "s1", "goal", "active", 10, NOW, NOW, NOW);
  for (const planId of ["a", "b"]) {
    db.query(
      "INSERT INTO plans (id, session_id, campaign_id, title, goal, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(planId, "s1", "c1", planId, planId, "draft", NOW, NOW);
  }
}

describe("reserveAdmissionClaims", () => {
  test("reserves a free surface before activation", () => {
    const db = openDatabase(":memory:");
    seed(db);
    const result = reserveAdmissionClaims(db, {
      campaignId: "c1",
      planId: "a",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });
    expect(result.reserved.length).toBe(1);
    expect(result.conflicts).toEqual([]);
  });

  test("a held surface refuses the admission and names the holder", () => {
    const db = openDatabase(":memory:");
    seed(db);
    reserveClaims(db, {
      campaignId: "c1",
      planId: "a",
      claims: [{ surface: "src/a.ts", kind: "path" }],
      now: NOW,
    });

    let caught: unknown;
    try {
      reserveAdmissionClaims(db, {
        campaignId: "c1",
        planId: "b",
        claims: [{ surface: "src/a.ts", kind: "path" }],
        now: NOW,
      });
    } catch (error) {
      caught = error;
    }
    const error = errorOf(caught);
    expect(error.code).toBe("conflict");
    expect(JSON.stringify(error.details)).toContain('"holderPlanId":"a"');
    const active = mustExist(
      rowOf<{ n: number }>(db.query("SELECT COUNT(*) AS n FROM plan_claims WHERE released_at IS NULL").get()),
      "row",
    );
    expect(active.n).toBe(1);
  });
});
