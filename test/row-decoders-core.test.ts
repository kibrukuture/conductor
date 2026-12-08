import { describe, expect, test } from "bun:test";
import { getPlan, getPlanSteps, getStep } from "#src/capabilities/plans/index.ts";
import { getRun, listRuns } from "#src/capabilities/runs/index.ts";
import { getSession, listSessions } from "#src/capabilities/sessions/index.ts";
import { getWorkspace, listWorkspaces } from "#src/engine/domain/workspace.ts";
import {
  decodePlanRow,
  decodeRunRow,
  decodeSessionRow,
  decodeStepRow,
  decodeWorkspaceRow,
} from "#src/engine/row-decoders.ts";
import { row } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

function seed() {
  const db = openDatabase(":memory:");
  db.query(
    "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws', 'ws', '/tmp/ws', ?, ?)",
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at)
     VALUES ('session', 'ws', 'generic-http', 'runtime', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at)
     VALUES ('plan', 'session', 1, 'plan', 'goal', 'active', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, status, priority, max_attempts, attempt_count, created_at, updated_at)
     VALUES ('step', 'plan', 1, 's1', 'step', 'description', 'pending', 0, 3, 0, ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at)
     VALUES ('run', 'step', 'session', 1, 'succeeded', ?, ?)`,
  ).run(NOW, NOW);
  return db;
}

function raw(db: ReturnType<typeof seed>, table: string): Record<string, unknown> {
  return row<Record<string, unknown>>(db.query(`SELECT * FROM ${table} LIMIT 1`).get()) ?? {};
}

function without(input: Record<string, unknown>, column: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== column));
}

describe("core row decoders", () => {
  test("every core table decodes its own row", () => {
    const db = seed();
    expect(decodeWorkspaceRow(raw(db, "workspaces")).id).toBe("ws");
    expect(decodeSessionRow(raw(db, "sessions")).id).toBe("session");
    expect(decodePlanRow(raw(db, "plans")).id).toBe("plan");
    expect(decodeStepRow(raw(db, "steps")).id).toBe("step");
    expect(decodeRunRow(raw(db, "runs")).id).toBe("run");
  });

  test("a bad plan column names the table and column", () => {
    const db = seed();
    const bad = { ...raw(db, "plans"), status: "bogus" };
    expect(() => decodePlanRow(bad)).toThrow("plans.status");
    const isMissing = without(raw(db, "plans"), "goal");
    expect(() => decodePlanRow(isMissing)).toThrow("plans.goal");
  });

  test("a bad step column names the table and column", () => {
    const db = seed();
    expect(() => decodeStepRow({ ...raw(db, "steps"), priority: "high" })).toThrow("steps.priority");
  });

  test("a bad run column names the table and column", () => {
    const db = seed();
    expect(() => decodeRunRow({ ...raw(db, "runs"), attempt: "once" })).toThrow("runs.attempt");
  });

  test("a bad session column names the table and column", () => {
    const db = seed();
    expect(() => decodeSessionRow({ ...raw(db, "sessions"), mode: "loud" })).toThrow("sessions.mode");
  });

  test("a bad workspace column names the table and column", () => {
    const db = seed();
    expect(() => decodeWorkspaceRow({ ...raw(db, "workspaces"), root_path: 42 })).toThrow("workspaces.root_path");
  });

  test("the core adapters return decoded rows", () => {
    const db = seed();
    expect(getWorkspace(db, "ws")?.root_path).toBe("/tmp/ws");
    expect(listWorkspaces(db)).toHaveLength(1);
    expect(getSession(db, "session")?.runtime).toBe("generic-http");
    expect(listSessions(db)).toHaveLength(1);
    expect(getPlan(db, "plan")?.status).toBe("active");
    expect(getPlanSteps(db, "plan")).toHaveLength(1);
    expect(getStep(db, "step")?.key).toBe("s1");
    expect(getRun(db, "run")?.status).toBe("succeeded");
    expect(listRuns(db)).toHaveLength(1);
  });
});
