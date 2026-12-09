import type { Database } from "bun:sqlite";
import { type StewardView, stewardView } from "#src/capabilities/steward/application/view.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

export const NOW = 1_700_000_000_000;

export function slotBase(): Database {
  const db = openDatabase(":memory:");
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws','/tmp',?,?)").run(
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, attached_at, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?,?)",
  ).run(NOW, NOW, NOW);
  return db;
}

export function addPlan(
  db: Database,
  input: {
    readonly id: string;
    readonly status?: string;
    readonly createdAt?: number;
    readonly branch?: string | null;
    readonly baseCommit?: string | null;
    readonly finalCheck?: string;
  },
): void {
  const createdAt = input.createdAt ?? NOW;
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, branch, base_commit,
       final_check_status, created_at, updated_at)
     VALUES (?, 'se', 1, ?, 'goal', ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.id,
    input.status ?? "draft",
    input.branch ?? null,
    input.baseCommit ?? null,
    input.finalCheck ?? "none",
    createdAt,
    createdAt,
  );
}

export function addStep(db: Database, planId: string, status = "done"): void {
  db.query(
    `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json,
       depends_on_json, status, created_at, updated_at)
     VALUES (?, ?, 1, 'one', 'one', 'd', '[]', '[]', ?, ?, ?)`,
  ).run(`st-${planId}`, planId, status, NOW, NOW);
}

export function slotSnapshot(db: Database, workspaceId = "ws"): StewardView {
  return mustExist(stewardView(db, workspaceId, NOW), "view");
}
