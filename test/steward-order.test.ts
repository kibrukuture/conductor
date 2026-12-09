import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectNext } from "#src/capabilities/steward/application/policy.ts";
import { stewardView } from "#src/capabilities/steward/application/view.ts";
import { mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

function addWorkspace(db: Database, id: string, root = `/tmp/${id}`): void {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    id,
    id,
    root,
    NOW,
    NOW,
  );
}

function addSession(
  db: Database,
  id: string,
  workspaceId: string,
  options: { attached?: boolean; detached?: boolean } = {},
): void {
  const attached = options.attached ?? true;
  const detached = options.detached ?? false;
  db.query(
    `INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, attached_at, detached_at, created_at, updated_at)
     VALUES (?, ?, 'opencode', ?, ?, ?, ?, ?)`,
  ).run(id, workspaceId, id, attached ? NOW : null, detached ? NOW : null, NOW, NOW);
}

function addPlan(
  db: Database,
  input: {
    id: string;
    sessionId: string;
    createdAt: number;
    status?: string;
    campaignId?: string | null;
  },
): void {
  db.query(
    `INSERT INTO plans (id, session_id, version, title, goal, status, campaign_id, created_at, updated_at)
     VALUES (?, ?, 1, ?, 'goal', ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.sessionId,
    input.id,
    input.status ?? "draft",
    input.campaignId ?? null,
    input.createdAt,
    input.createdAt,
  );
}

function addCampaign(
  db: Database,
  input: {
    id: string;
    workspaceId: string;
    sessionId: string;
    status: string;
    startedAt: number;
    deadlineAt?: number | null;
    maxPlans?: number;
    planCount?: number;
  },
): void {
  db.query(
    `INSERT INTO campaigns (id, workspace_id, session_id, goal, status, max_plans, plan_count,
       started_at, deadline_at, created_at, updated_at)
     VALUES (?, ?, ?, 'goal', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.workspaceId,
    input.sessionId,
    input.status,
    input.maxPlans ?? 10,
    input.planCount ?? 0,
    input.startedAt,
    input.deadlineAt ?? null,
    NOW,
    NOW,
  );
}

function deferPlan(db: Database, planId: string, workspaceId: string): void {
  db.query(
    `INSERT INTO steward_deferrals (plan_id, workspace_id, deferred_by, reason, deferred_at, created_at, updated_at)
     VALUES (?, ?, 'owner', 'later', ?, ?, ?)`,
  ).run(planId, workspaceId, NOW, NOW, NOW);
}

function base(): Database {
  const db = openDatabase(":memory:");
  addWorkspace(db, "ws");
  addWorkspace(db, "other");
  addSession(db, "se", "ws");
  addSession(db, "se-off", "ws", { detached: true });
  addSession(db, "se-other", "other");
  return db;
}

function snapshotFor(db: Database, workspaceId: string) {
  return mustExist(stewardView(db, workspaceId, NOW), "view");
}

describe("the Steward chronological policy", () => {
  test("a pool of 100 drafts returns the oldest", () => {
    const db = base();
    for (let index = 0; index < 100; index++) {
      addPlan(db, {
        id: `pl-${String(index).padStart(3, "0")}`,
        sessionId: "se",
        createdAt: NOW + index,
      });
    }
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-000" });
  });

  test("a created_at tie breaks by id", () => {
    const db = base();
    addPlan(db, { id: "pl-b", sessionId: "se", createdAt: NOW });
    addPlan(db, { id: "pl-a", sessionId: "se", createdAt: NOW });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-a" });
  });

  test("a deferred plan is excluded", () => {
    const db = base();
    addPlan(db, { id: "pl-deferred", sessionId: "se", createdAt: NOW });
    addPlan(db, { id: "pl-live", sessionId: "se", createdAt: NOW + 1 });
    deferPlan(db, "pl-deferred", "ws");
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-live" });
  });

  test("a non-draft is excluded", () => {
    const db = base();
    addPlan(db, { id: "pl-done", sessionId: "se", createdAt: NOW, status: "done" });
    addPlan(db, { id: "pl-draft", sessionId: "se", createdAt: NOW + 1 });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-draft" });
  });

  test("another workspace is excluded", () => {
    const db = base();
    addPlan(db, { id: "pl-other", sessionId: "se-other", createdAt: NOW });
    addPlan(db, { id: "pl-live", sessionId: "se", createdAt: NOW + 1 });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-live" });
  });

  test("a detached session is excluded", () => {
    const db = base();
    addPlan(db, { id: "pl-detached", sessionId: "se-off", createdAt: NOW });
    addPlan(db, { id: "pl-live", sessionId: "se", createdAt: NOW + 1 });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-live" });
  });

  test("a draft from an exhausted campaign is excluded", () => {
    const db = base();
    addCampaign(db, {
      id: "camp-exhausted",
      workspaceId: "ws",
      sessionId: "se",
      status: "exhausted",
      startedAt: NOW,
    });
    addPlan(db, { id: "pl-exhausted", sessionId: "se", createdAt: NOW, campaignId: "camp-exhausted" });
    addPlan(db, { id: "pl-live", sessionId: "se", createdAt: NOW + 1 });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-live" });
  });

  test("a campaign-scoped pool ignores a campaign-less draft", () => {
    const db = base();
    addCampaign(db, {
      id: "camp-active",
      workspaceId: "ws",
      sessionId: "se",
      status: "active",
      startedAt: NOW,
    });
    addPlan(db, { id: "pl-free", sessionId: "se", createdAt: NOW });
    addPlan(db, { id: "pl-campaign", sessionId: "se", createdAt: NOW + 1, campaignId: "camp-active" });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-campaign" });
  });

  test("the oldest eligible campaign is chosen", () => {
    const db = base();
    addSession(db, "se-two", "ws");
    addCampaign(db, {
      id: "camp-newer",
      workspaceId: "ws",
      sessionId: "se-two",
      status: "active",
      startedAt: NOW + 1,
    });
    addCampaign(db, {
      id: "camp-older",
      workspaceId: "ws",
      sessionId: "se",
      status: "active",
      startedAt: NOW,
    });
    addPlan(db, { id: "pl-newer", sessionId: "se", createdAt: NOW, campaignId: "camp-newer" });
    addPlan(db, { id: "pl-older", sessionId: "se", createdAt: NOW + 2, campaignId: "camp-older" });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-older" });
  });

  test("a deadline-passed campaign is excluded", () => {
    const db = base();
    addCampaign(db, {
      id: "camp-late",
      workspaceId: "ws",
      sessionId: "se",
      status: "active",
      startedAt: NOW,
      deadlineAt: NOW - 1,
    });
    addPlan(db, { id: "pl-late", sessionId: "se", createdAt: NOW, campaignId: "camp-late" });
    addPlan(db, { id: "pl-free", sessionId: "se", createdAt: NOW + 1 });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-free" });
  });

  test("a base-null draft in a repository is not selected", () => {
    const db = base();
    const root = mkdtempSync(join(tmpdir(), "conductor-repo-"));
    Bun.spawnSync(["git", "init", "-q", root], { stdout: "pipe", stderr: "pipe" });
    addWorkspace(db, "repo", root);
    addSession(db, "se-repo", "repo");
    addPlan(db, { id: "pl-null-base", sessionId: "se-repo", createdAt: NOW });
    addPlan(db, { id: "pl-based", sessionId: "se-repo", createdAt: NOW + 1 });
    db.query("UPDATE plans SET base_commit = 'base-sha' WHERE id = 'pl-based'").run();

    expect(selectNext(db, snapshotFor(db, "repo"))).toEqual({ planId: "pl-based" });
  });

  test("a base-null draft outside a repository stays eligible", () => {
    const db = base();
    addPlan(db, { id: "pl-null-base", sessionId: "se", createdAt: NOW });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-null-base" });
  });

  test("a campaign at its plan cap is excluded", () => {
    const db = base();
    addCampaign(db, {
      id: "camp-full",
      workspaceId: "ws",
      sessionId: "se",
      status: "active",
      startedAt: NOW,
      maxPlans: 1,
      planCount: 1,
    });
    addPlan(db, { id: "pl-full", sessionId: "se", createdAt: NOW, campaignId: "camp-full" });
    addPlan(db, { id: "pl-free", sessionId: "se", createdAt: NOW + 1 });
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ planId: "pl-free" });
  });

  test("an empty pool is explicit, not an exception", () => {
    const db = base();
    expect(selectNext(db, snapshotFor(db, "ws"))).toEqual({ reason: "empty", detail: "no eligible draft" });
  });

  test("two calls are deterministic", () => {
    const db = base();
    addPlan(db, { id: "pl-a", sessionId: "se", createdAt: NOW });
    addPlan(db, { id: "pl-b", sessionId: "se", createdAt: NOW + 1 });
    const snapshot = snapshotFor(db, "ws");
    expect(selectNext(db, snapshot)).toEqual(selectNext(db, snapshot));
  });
});
