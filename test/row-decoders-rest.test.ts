import { describe, expect, test } from "bun:test";
import { getApproval } from "#src/capabilities/approvals/index.ts";
import { listArtifacts } from "#src/capabilities/artifacts/index.ts";
import { getCampaign, listCampaigns } from "#src/capabilities/campaigns/index.ts";
import { getEvent } from "#src/capabilities/events/index.ts";
import { getActiveLease } from "#src/capabilities/leases/index.ts";
import { SqliteModelHealth } from "#src/capabilities/models/routing.ts";
import { getBudget } from "#src/engine/domain/budget.ts";
import {
  decodeApprovalRow,
  decodeArtifactRow,
  decodeBudgetRow,
  decodeCampaignRow,
  decodeEventRow,
  decodeLeaseRow,
  decodeMemoryRow,
  decodeModelHealthRow,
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
    `INSERT INTO budgets (id, scope, scope_id, period, created_at, updated_at)
     VALUES ('budget', 'day', 'ws', '2026-12-08', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO approvals (id, session_id, kind, payload_json, status, channel, requested_at, expires_at, created_at, updated_at)
     VALUES ('approval', 'session', 'plan_approval', '{}', 'pending', 'cli', ?, ?, ?, ?)`,
  ).run(NOW, NOW + 1000, NOW, NOW);
  db.query(
    `INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, plan_count, started_at, created_at, updated_at)
     VALUES ('campaign', 'ws', 'session', 'goal', 'active', 2, 0, ?, ?, ?)`,
  ).run(NOW, NOW, NOW);
  db.query(
    `INSERT INTO events (id, source, source_event_id, type, payload_json, received_at, dedupe_key, status, attempts, created_at, updated_at)
     VALUES ('event', 'mcp', 'src-1', 'message', '{}', ?, 'dedupe-1', 'pending', 0, ?, ?)`,
  ).run(NOW, NOW, NOW);
  db.query(
    `INSERT INTO artifacts (id, kind, path, bytes, sha256, created_at, updated_at)
     VALUES ('artifact', 'file', '/tmp/a.png', 10, 'abc', ?, ?)`,
  ).run(NOW, NOW);
  db.query(
    `INSERT INTO leases (id, session_id, owner_id, acquired_at, heartbeat_at, expires_at, created_at, updated_at)
     VALUES ('lease', 'session', 'owner', ?, ?, ?, ?, ?)`,
  ).run(NOW, NOW, NOW + 1000, NOW, NOW);
  db.query(
    `INSERT INTO memories (id, workspace_id, kind, text, tags_json, created_at, updated_at)
     VALUES ('memory', 'ws', 'decision', 'note', '[]', ?, ?)`,
  ).run(NOW, NOW);
  db.query("INSERT INTO model_health (model, failures, cooldown_until, updated_at) VALUES ('m', 0, NULL, ?)").run(NOW);
  return db;
}

function raw(db: ReturnType<typeof seed>, table: string): Record<string, unknown> {
  return row<Record<string, unknown>>(db.query(`SELECT * FROM ${table} LIMIT 1`).get()) ?? {};
}

describe("remaining row decoders", () => {
  test("every remaining table decodes its own row", () => {
    const db = seed();
    expect(decodeBudgetRow(raw(db, "budgets")).id).toBe("budget");
    expect(decodeApprovalRow(raw(db, "approvals")).id).toBe("approval");
    expect(decodeCampaignRow(raw(db, "campaigns")).id).toBe("campaign");
    expect(decodeEventRow(raw(db, "events")).id).toBe("event");
    expect(decodeArtifactRow(raw(db, "artifacts")).id).toBe("artifact");
    expect(decodeLeaseRow(raw(db, "leases")).id).toBe("lease");
    expect(decodeMemoryRow(raw(db, "memories")).id).toBe("memory");
    expect(decodeModelHealthRow(raw(db, "model_health")).model).toBe("m");
  });

  test("bad columns name the table and column", () => {
    const db = seed();
    expect(() => decodeBudgetRow({ ...raw(db, "budgets"), scope: "week" })).toThrow("budgets.scope");
    expect(() => decodeApprovalRow({ ...raw(db, "approvals"), status: "maybe" })).toThrow("approvals.status");
    expect(() => decodeCampaignRow({ ...raw(db, "campaigns"), status: "maybe" })).toThrow("campaigns.status");
    expect(() => decodeEventRow({ ...raw(db, "events"), status: "maybe" })).toThrow("events.status");
    expect(() => decodeArtifactRow({ ...raw(db, "artifacts"), bytes: "ten" })).toThrow("artifacts.bytes");
    expect(() => decodeLeaseRow({ ...raw(db, "leases"), expires_at: null })).toThrow("leases.expires_at");
    expect(() => decodeMemoryRow({ ...raw(db, "memories"), tags_json: 1 })).toThrow("memories.tags_json");
    expect(() => decodeModelHealthRow({ ...raw(db, "model_health"), failures: "none" })).toThrow(
      "model_health.failures",
    );
  });

  test("the stores return decoded rows", () => {
    const db = seed();
    expect(getBudget(db, "budget")?.scope).toBe("day");
    expect(getApproval(db, "approval")?.status).toBe("pending");
    expect(getCampaign(db, "campaign")?.status).toBe("active");
    expect(listCampaigns(db)).toHaveLength(1);
    expect(getEvent(db, "event")?.status).toBe("pending");
    expect(listArtifacts(db)).toHaveLength(1);
    expect(getActiveLease(db, "session")?.owner_id).toBe("owner");
  });

  test("model health is decoded before it is trusted", () => {
    const db = seed();
    expect(new SqliteModelHealth(db).isDown("m", NOW)).toBe(false);
    db.query("UPDATE model_health SET cooldown_until = ? WHERE model = 'm'").run(NOW + 1000);
    expect(new SqliteModelHealth(db).isDown("m", NOW)).toBe(true);
  });

  test("no adapter casts a row", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const roots = [
      "src/capabilities/plans",
      "src/capabilities/runs",
      "src/capabilities/sessions",
      "src/capabilities/campaigns",
    ];
    for (const root of roots) {
      const dir = join(root, "adapters");
      let entries: string[] = [];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        const text = readFileSync(join(dir, entry), "utf8");
        expect(text).not.toMatch(/\bas\s+\w*Row\b/);
      }
    }
  });
});
