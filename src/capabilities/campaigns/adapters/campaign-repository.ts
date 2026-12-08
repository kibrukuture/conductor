import type { Database } from "bun:sqlite";
import type { CampaignRow, CampaignStatus } from "#src/capabilities/campaigns/domain/campaign.ts";
import { decodeCampaignRow, decodeCampaignRows } from "#src/engine/row-decoders.ts";
import { mustExist, ulid } from "#src/shared/core.ts";

export function createCampaign(
  db: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    goal: string;
    maxPlans: number;
    deadlineAt?: number | null;
    now: number;
  },
): CampaignRow {
  const id = ulid();
  db.query(
    `INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, plan_count, started_at, deadline_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', ?, 0, ?, ?, ?, ?)`,
  ).run(
    id,
    input.workspaceId,
    input.sessionId,
    input.goal,
    input.maxPlans,
    input.now,
    input.deadlineAt ?? null,
    input.now,
    input.now,
  );
  return mustExist(getCampaign(db, id), "row");
}

/** The one active campaign on a session, if any. The database enforces one. */
export function activeCampaignForSession(db: Database, sessionId: string): CampaignRow | null {
  const raw = db.query("SELECT * FROM campaigns WHERE session_id = ? AND status = 'active'").get(sessionId);
  return raw === null ? null : decodeCampaignRow(raw);
}

export function getCampaign(db: Database, id: string): CampaignRow | null {
  const raw = db.query("SELECT * FROM campaigns WHERE id = ?").get(id);
  return raw === null ? null : decodeCampaignRow(raw);
}

export function listCampaigns(db: Database, status?: CampaignStatus): CampaignRow[] {
  if (status)
    return decodeCampaignRows(db.query("SELECT * FROM campaigns WHERE status = ? ORDER BY created_at").all(status));
  return decodeCampaignRows(db.query("SELECT * FROM campaigns ORDER BY created_at").all());
}

export function updateCampaign(
  db: Database,
  id: string,
  fields: { status?: CampaignStatus; planCount?: number; lastPlanId?: string | null; stopReason?: string | null },
  now: number,
): CampaignRow {
  const sets: string[] = ["updated_at = ?"];
  const bindings: (string | number | null)[] = [now];
  if (fields.status !== undefined) {
    sets.push("status = ?");
    bindings.push(fields.status);
  }
  if (fields.planCount !== undefined) {
    sets.push("plan_count = ?");
    bindings.push(fields.planCount);
  }
  if (fields.lastPlanId !== undefined) {
    sets.push("last_plan_id = ?");
    bindings.push(fields.lastPlanId);
  }
  if (fields.stopReason !== undefined) {
    sets.push("stop_reason = ?");
    bindings.push(fields.stopReason);
  }
  db.query(`UPDATE campaigns SET ${sets.join(", ")} WHERE id = ?`).run(...bindings, id);
  return mustExist(getCampaign(db, id), "row");
}
