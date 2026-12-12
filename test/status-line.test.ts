import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { getPlanSteps } from "#src/capabilities/plans/index.ts";
import { statusLine } from "#src/engine/status-line.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { makeCtx } from "#test/conductor-fixture.ts";

const NOW = 1_700_000_000_000;
const PLAN = "pl-status";

function baseDb(): Database {
  const db = openDatabase(":memory:");
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws','/tmp',?,?)").run(
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
  return db;
}

function insertPlan(db: Database, status: string, finishStatus = "none", finishError: string | null = null): void {
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit, final_check_status, finish_status, finish_error_json, created_at, updated_at)
     VALUES (?, 'se', 1, 'status', 'goal', ?, 'conductor/x', 'base-sha', 'passed', ?, ?, ?, ?)`,
  ).run(PLAN, status, finishStatus, finishError, NOW, NOW);
}

function insertStep(db: Database, status: string, staleReason: string | null = null): void {
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status, stale_reason, created_at, updated_at)
     VALUES ('st-one', ?, 1, 'one', 'one', 'd', '[]', '[]', ?, ?, ?, ?)`,
  ).run(PLAN, status, staleReason, NOW, NOW);
}

const HOST = { now: () => NOW, ownerId: "daemon-a", isKilled: () => false };

describe("status line", () => {
  test("driving names the daemon, plan and step", () => {
    const db = baseDb();
    insertPlan(db, "active");
    insertStep(db, "running");
    const line = statusLine({ db, ...HOST });
    expect(line.startsWith("Conductor status: driving.")).toBe(true);
    expect(line).toContain("daemon-a");
    expect(line).toContain(PLAN);
    expect(line).toContain("one");
  });

  test("waiting names the exact condition and when it clears", () => {
    const db = baseDb();
    insertPlan(db, "active", "waiting");
    const line = statusLine({ db, ...HOST });
    expect(line.startsWith("Conductor status: waiting.")).toBe(true);
    expect(line).toContain("finish phase");
    expect(line).toContain("clears when");
  });

  test("blocked names the cause and the owner", () => {
    const db = baseDb();
    insertPlan(db, "blocked", "failed", JSON.stringify({ check: "gate: failure", owner: "ops" }));
    const line = statusLine({ db, ...HOST });
    expect(line.startsWith("Conductor status: blocked.")).toBe(true);
    expect(line).toContain("gate: failure");
    expect(line).toContain("ops must fix");
  });

  test("idle says why nothing runs", () => {
    const line = statusLine({ db: baseDb(), ...HOST });
    expect(line.startsWith("Conductor status: idle.")).toBe(true);
    expect(line).toContain("no active plan");
  });

  test("the step prompt starts with the same line the status returns", () => {
    const ctx = makeCtx({ attach: true });
    const plan = ctx.conductor.createPlan({
      sessionId: ctx.sessionId,
      title: "status",
      goal: "status",
      steps: [
        {
          key: "one",
          title: "one",
          description: "one",
          acceptance: [{ kind: "command", command: "true" }],
        },
      ],
    });
    ctx.db.query("UPDATE plans SET status = 'active' WHERE id = ?").run(plan.id);
    const step = mustExist(getPlanSteps(ctx.db, plan.id)[0], "step");
    const line = statusLine(ctx.conductor);
    expect(line.startsWith("Conductor status: driving.")).toBe(true);
    const prompt = ctx.conductor.composeForStep(step, plan);
    expect(prompt.text.startsWith(line)).toBe(true);
    expect(ctx.conductor.status()["statusLine"]).toBe(line);
  });
});
