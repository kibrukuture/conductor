import type { Database } from "bun:sqlite";
import { ConductorError, parseJson, redact, toJson, ulid } from "./shared/core";
import { tx } from "./shared/db";

export type PlanStatus = "draft" | "awaiting_approval" | "active" | "paused" | "blocked" | "done" | "cancelled";
export type StepStatus = "pending" | "ready" | "running" | "verifying" | "done" | "repairing" | "blocked" | "cancelled";
export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "uncertain" | "cancelled";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";
export type TaskStatus = "new" | "planned" | "in_progress" | "done" | "dropped";
export type SessionMode = "off" | "auto" | "on";
export type ClassificationDecision =
  | "ephemeral"
  | "ask"
  | "propose"
  | "attached"
  | "declined"
  | "promoted"
  | "detached"
  | "disabled";

export interface WorkspaceRow {
  id: string;
  name: string;
  root_path: string;
  policy_json: string;
  created_at: number;
  updated_at: number;
}

export interface SessionRow {
  id: string;
  workspace_id: string;
  runtime: string;
  runtime_session_id: string;
  mode: SessionMode;
  classification_score: number | null;
  classification_reasons_json: string | null;
  classification_decision: ClassificationDecision | null;
  classification_request_hash: string | null;
  classifier_version: string | null;
  classified_at: number | null;
  attached_at: number | null;
  detached_at: number | null;
  continuation_count: number;
  last_continuation_at: number | null;
  force_handoff_at: number | null;
  canary_pending_at: number | null;
  canary_expected_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface LeaseRow {
  id: string;
  session_id: string;
  owner_id: string;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
  released_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface PlanRow {
  id: string;
  session_id: string;
  version: number;
  title: string;
  goal: string;
  status: PlanStatus;
  budget_id: string | null;
  parent_plan_id: string | null;
  parent_step_id: string | null;
  final_check_json: string | null;
  final_check_status: "none" | "pending" | "passed" | "failed";
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface StepRow {
  id: string;
  plan_id: string;
  plan_version: number;
  key: string;
  title: string;
  description: string;
  acceptance_json: string;
  depends_on_json: string;
  status: StepStatus;
  priority: number;
  max_attempts: number;
  attempt_count: number;
  model: string | null;
  runtime: string | null;
  child_plan_id: string | null;
  delegate_json: string | null;
  verifier_json: string | null;
  verifier_plan_id: string | null;
  verifier_feedback: string | null;
  model_variant: string | null;
  effort_noted_at: number | null;
  escalated_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RunRow {
  id: string;
  step_id: string;
  session_id: string;
  attempt: number;
  status: RunStatus;
  started_at: number | null;
  ended_at: number | null;
  exit_code: number | null;
  summary: string | null;
  token_usage_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface AttemptRow {
  id: string;
  run_id: string;
  number: number;
  prompt_hash: string;
  result: string | null;
  failure_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface ApprovalRow {
  id: string;
  session_id: string | null;
  plan_id: string | null;
  step_id: string | null;
  run_id: string | null;
  kind: string;
  payload_json: string;
  status: ApprovalStatus;
  channel: string;
  token_hash: string | null;
  requested_at: number;
  expires_at: number;
  decided_at: number | null;
  decided_by: string | null;
  reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface TaskRow {
  id: string;
  source: string;
  source_id: string;
  title: string;
  body: string | null;
  url: string | null;
  status: TaskStatus;
  priority: number;
  plan_id: string | null;
  dedupe_key: string;
  created_at: number;
  updated_at: number;
}

export interface EventRow {
  id: string;
  source: string;
  source_event_id: string;
  type: string;
  payload_json: string;
  received_at: number;
  processed_at: number | null;
  dedupe_key: string;
  status: "pending" | "processing" | "processed" | "failed";
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface OutboxRow {
  id: string;
  topic: string;
  payload_json: string;
  status: "pending" | "processing" | "done" | "failed";
  attempts: number;
  available_at: number;
  locked_until: number | null;
  last_error: string | null;
  dedupe_key: string | null;
  created_at: number;
  updated_at: number;
}

export interface BudgetRow {
  id: string;
  scope: "workspace" | "plan" | "day";
  scope_id: string;
  period: string;
  max_tokens: number | null;
  max_minutes: number | null;
  max_attempts: number | null;
  max_concurrent: number | null;
  used_tokens: number;
  used_minutes: number;
  used_attempts: number;
  created_at: number;
  updated_at: number;
}

export type CampaignStatus = "active" | "paused" | "done" | "cancelled" | "exhausted";

export interface CampaignRow {
  id: string;
  workspace_id: string;
  session_id: string;
  goal: string;
  status: CampaignStatus;
  max_plans: number;
  plan_count: number;
  started_at: number;
  deadline_at: number | null;
  last_plan_id: string | null;
  stop_reason: string | null;
  created_at: number;
  updated_at: number;
}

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
  return getCampaign(db, id)!;
}

export function getCampaign(db: Database, id: string): CampaignRow | null {
  return (db.query("SELECT * FROM campaigns WHERE id = ?").get(id) as CampaignRow | null) ?? null;
}

export function listCampaigns(db: Database, status?: CampaignStatus): CampaignRow[] {
  if (status)
    return db.query("SELECT * FROM campaigns WHERE status = ? ORDER BY created_at").all(status) as CampaignRow[];
  return db.query("SELECT * FROM campaigns ORDER BY created_at").all() as CampaignRow[];
}

export function updateCampaign(
  db: Database,
  id: string,
  fields: { status?: CampaignStatus; planCount?: number; lastPlanId?: string | null; stopReason?: string | null },
  now: number,
): CampaignRow {
  const sets: string[] = ["updated_at = ?"];
  const values: (string | number | null)[] = [now];
  if (fields.status !== undefined) {
    sets.push("status = ?");
    values.push(fields.status);
  }
  if (fields.planCount !== undefined) {
    sets.push("plan_count = ?");
    values.push(fields.planCount);
  }
  if (fields.lastPlanId !== undefined) {
    sets.push("last_plan_id = ?");
    values.push(fields.lastPlanId);
  }
  if (fields.stopReason !== undefined) {
    sets.push("stop_reason = ?");
    values.push(fields.stopReason);
  }
  db.query(`UPDATE campaigns SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  return getCampaign(db, id)!;
}

export type PlanningStatus = "pending" | "draft_created" | "failed" | "cancelled";

export interface PlanningRequestRow {
  id: string;
  session_id: string;
  task_id: string | null;
  campaign_id: string | null;
  goal: string;
  status: PlanningStatus;
  plan_id: string | null;
  run_id: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export function createPlanningRequest(
  db: Database,
  input: {
    id: string;
    sessionId: string;
    taskId?: string | null;
    campaignId?: string | null;
    goal: string;
    now: number;
  },
): PlanningRequestRow {
  db.query(
    `INSERT INTO planning_requests (id, session_id, task_id, campaign_id, goal, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(input.id, input.sessionId, input.taskId ?? null, input.campaignId ?? null, input.goal, input.now, input.now);
  return getPlanningRequest(db, input.id)!;
}

export function getPlanningRequest(db: Database, id: string): PlanningRequestRow | null {
  return (db.query("SELECT * FROM planning_requests WHERE id = ?").get(id) as PlanningRequestRow | null) ?? null;
}

export function listPlanningRequests(db: Database, status?: PlanningStatus): PlanningRequestRow[] {
  if (status) {
    return db
      .query("SELECT * FROM planning_requests WHERE status = ? ORDER BY created_at")
      .all(status) as PlanningRequestRow[];
  }
  return db.query("SELECT * FROM planning_requests ORDER BY created_at").all() as PlanningRequestRow[];
}

export function updatePlanningRequest(
  db: Database,
  id: string,
  fields: { status?: PlanningStatus; planId?: string | null; runId?: string | null; error?: string | null },
  now: number,
): PlanningRequestRow {
  const sets: string[] = ["updated_at = ?"];
  const values: (string | number | null)[] = [now];
  if (fields.status !== undefined) {
    sets.push("status = ?");
    values.push(fields.status);
  }
  if (fields.planId !== undefined) {
    sets.push("plan_id = ?");
    values.push(fields.planId);
  }
  if (fields.runId !== undefined) {
    sets.push("run_id = ?");
    values.push(fields.runId);
  }
  if (fields.error !== undefined) {
    sets.push("error = ?");
    values.push(fields.error);
  }
  db.query(`UPDATE planning_requests SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  return getPlanningRequest(db, id)!;
}

export interface ArtifactRow {
  id: string;
  run_id: string | null;
  kind: string;
  path: string;
  bytes: number;
  sha256: string;
  created_at: number;
  updated_at: number;
}

// ------------------------------------------------------------------- search

/** Upserts one searchable entity. The FTS table follows through triggers. */
export function indexFor(
  db: Database,
  kind: "event" | "plan" | "step" | "memory",
  entityId: string,
  text: string,
  now: number,
): void {
  db.query(
    `INSERT INTO search_index (kind, entity_id, text, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(kind, entity_id) DO UPDATE SET text = excluded.text`,
  ).run(kind, entityId, text, now);
}

/**
 * Turns arbitrary user text into safe FTS5: every token is a quoted phrase.
 * AND is precise (search); OR is permissive and ranked by bm25 (recall).
 */
export function sanitizeFtsQuery(query: string, operator: "AND" | "OR" = "AND"): string {
  return query
    .split(/\s+/)
    .map((token) => token.replace(/["*^():-]/g, "").trim())
    .filter(Boolean)
    .map((token) => `"${token}"`)
    .join(` ${operator} `);
}

export interface SearchHit {
  kind: string;
  entityId: string;
  snippet: string;
}

export function searchIndex(db: Database, query: string, options: { kind?: string; limit?: number } = {}): SearchHit[] {
  const match = sanitizeFtsQuery(query);
  if (!match) return [];
  const limit = options.limit ?? 20;
  const rows = options.kind
    ? (db
        .query(
          `SELECT s.kind, s.entity_id, snippet(search_fts, 0, '[', ']', '...', 12) AS snippet
           FROM search_fts JOIN search_index s ON s.id = search_fts.rowid
           WHERE search_fts MATCH ? AND s.kind = ?
           ORDER BY bm25(search_fts) LIMIT ?`,
        )
        .all(match, options.kind, limit) as { kind: string; entity_id: string; snippet: string }[])
    : (db
        .query(
          `SELECT s.kind, s.entity_id, snippet(search_fts, 0, '[', ']', '...', 12) AS snippet
           FROM search_fts JOIN search_index s ON s.id = search_fts.rowid
           WHERE search_fts MATCH ?
           ORDER BY bm25(search_fts) LIMIT ?`,
        )
        .all(match, limit) as { kind: string; entity_id: string; snippet: string }[]);
  return rows.map((row) => ({ kind: row.kind, entityId: row.entity_id, snippet: row.snippet }));
}

// ------------------------------------------------------------------ memory

export interface MemoryRow {
  id: string;
  workspace_id: string;
  plan_id: string | null;
  kind: string;
  text: string;
  tags_json: string;
  created_at: number;
  updated_at: number;
}

export interface MemoryHit {
  id: string;
  kind: string;
  text: string;
  planId: string | null;
  snippet: string;
}

export function remember(
  db: Database,
  input: { workspaceId: string; planId?: string | null; kind: string; text: string; tags?: string[]; now: number },
): MemoryRow {
  const id = ulid();
  db.query(
    `INSERT INTO memories (id, workspace_id, plan_id, kind, text, tags_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.workspaceId,
    input.planId ?? null,
    input.kind,
    input.text,
    toJson(input.tags ?? []),
    input.now,
    input.now,
  );
  return db.query("SELECT * FROM memories WHERE id = ?").get(id) as MemoryRow;
}

const RECALL_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "for",
  "to",
  "of",
  "in",
  "on",
  "with",
  "is",
  "are",
  "be",
  "by",
  "from",
  "as",
  "it",
  "this",
  "that",
  "at",
  "must",
  "should",
  "do",
  "does",
  "not",
  "no",
  "use",
  "uses",
  "using",
  "can",
  "will",
  "into",
  "when",
  "then",
  "than",
  "so",
  "if",
  "all",
  "any",
  "each",
  "every",
  "its",
  "our",
  "your",
  "their",
]);

/** Recall is permissive but ignores words that would match everything. */
export function recallQuery(text: string): string {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length > 2 && !RECALL_STOPWORDS.has(token));
  return sanitizeFtsQuery([...new Set(tokens)].join(" "), "OR");
}

export function recall(db: Database, query: string, options: { workspaceId: string; limit?: number }): MemoryHit[] {
  const match = recallQuery(query);
  if (!match) return [];
  const rows = db
    .query(
      `SELECT m.id, m.kind, m.text, m.plan_id, snippet(memories_fts, 0, '[', ']', '...', 10) AS snippet
       FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE memories_fts MATCH ? AND m.workspace_id = ?
       ORDER BY bm25(memories_fts) LIMIT ?`,
    )
    .all(match, options.workspaceId, options.limit ?? 5) as {
    id: string;
    kind: string;
    text: string;
    plan_id: string | null;
    snippet: string;
  }[];
  return rows.map((row) => ({ id: row.id, kind: row.kind, text: row.text, planId: row.plan_id, snippet: row.snippet }));
}

function transition(
  db: Database,
  table: "plans" | "steps" | "runs" | "approvals" | "tasks",
  id: string,
  from: string[],
  to: string,
  fields: Record<string, string | number | null> = {},
  now: number,
): boolean {
  const sets = ["status = ?", "updated_at = ?"];
  const values: (string | number | null)[] = [to, now];
  for (const [key, value] of Object.entries(fields)) {
    sets.push(`${key} = ?`);
    values.push(value);
  }
  const placeholders = from.map(() => "?").join(", ");
  const sql = `UPDATE ${table} SET ${sets.join(", ")} WHERE id = ? AND status IN (${placeholders})`;
  const result = db.query(sql).run(...values, id, ...from);
  return result.changes === 1;
}

export function audit(
  db: Database,
  now: number,
  actor: string,
  action: string,
  entityType: string,
  entityId: string,
  before?: unknown,
  after?: unknown,
): void {
  db.query(
    `INSERT INTO audit_log (id, actor, action, entity_type, entity_id, before_json, after_json, at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ulid(),
    actor,
    action,
    entityType,
    entityId,
    before === undefined ? null : toJson(redact(before)),
    after === undefined ? null : toJson(redact(after)),
    now,
    now,
    now,
  );
}

// ---------------------------------------------------------------- workspaces

export function createWorkspace(
  db: Database,
  input: { name: string; rootPath: string; policy?: unknown; now: number },
): WorkspaceRow {
  const id = ulid();
  db.query(
    "INSERT INTO workspaces (id, name, root_path, policy_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, input.name, input.rootPath, toJson(input.policy ?? {}), input.now, input.now);
  return getWorkspace(db, id)!;
}

export function getWorkspace(db: Database, id: string): WorkspaceRow | null {
  return (db.query("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | null) ?? null;
}

export function getWorkspaceByRoot(db: Database, rootPath: string): WorkspaceRow | null {
  return (db.query("SELECT * FROM workspaces WHERE root_path = ?").get(rootPath) as WorkspaceRow | null) ?? null;
}

export function listWorkspaces(db: Database): WorkspaceRow[] {
  return db.query("SELECT * FROM workspaces ORDER BY created_at").all() as WorkspaceRow[];
}

// ------------------------------------------------------------------ sessions

export function upsertSession(
  db: Database,
  input: {
    workspaceId: string;
    runtime: string;
    runtimeSessionId: string;
    mode?: SessionMode;
    now: number;
  },
): SessionRow {
  return tx(db, () => {
    const existing = db
      .query("SELECT * FROM sessions WHERE runtime = ? AND runtime_session_id = ?")
      .get(input.runtime, input.runtimeSessionId) as SessionRow | null;
    if (existing) return existing;
    const id = ulid();
    db.query(
      `INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, mode, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.workspaceId, input.runtime, input.runtimeSessionId, input.mode ?? "auto", input.now, input.now);
    return getSession(db, id)!;
  });
}

export function getSession(db: Database, id: string): SessionRow | null {
  return (db.query("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null) ?? null;
}

export function listSessions(db: Database, workspaceId?: string): SessionRow[] {
  if (workspaceId) {
    return db
      .query("SELECT * FROM sessions WHERE workspace_id = ? ORDER BY created_at")
      .all(workspaceId) as SessionRow[];
  }
  return db.query("SELECT * FROM sessions ORDER BY created_at").all() as SessionRow[];
}

export function recordClassification(
  db: Database,
  sessionId: string,
  input: {
    score: number;
    reasons: unknown;
    decision: ClassificationDecision;
    requestHash: string;
    classifierVersion: string;
    now: number;
  },
): SessionRow {
  db.query(
    `UPDATE sessions SET classification_score = ?, classification_reasons_json = ?, classification_decision = ?,
       classification_request_hash = ?, classifier_version = ?, classified_at = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    input.score,
    toJson(input.reasons),
    input.decision,
    input.requestHash,
    input.classifierVersion,
    input.now,
    input.now,
    sessionId,
  );
  return getSession(db, sessionId)!;
}

export function setSessionMode(db: Database, sessionId: string, mode: SessionMode, now: number): SessionRow {
  db.query("UPDATE sessions SET mode = ?, updated_at = ? WHERE id = ?").run(mode, now, sessionId);
  return getSession(db, sessionId)!;
}

export function markSessionAttached(db: Database, sessionId: string, now: number): void {
  db.query("UPDATE sessions SET attached_at = ?, detached_at = NULL, updated_at = ? WHERE id = ?").run(
    now,
    now,
    sessionId,
  );
}

export function recordContinuation(db: Database, sessionId: string, now: number): void {
  db.query(
    "UPDATE sessions SET continuation_count = continuation_count + 1, last_continuation_at = ?, updated_at = ? WHERE id = ?",
  ).run(now, now, sessionId);
}

export function markSessionDetached(db: Database, sessionId: string, now: number): void {
  db.query("UPDATE sessions SET detached_at = ?, updated_at = ? WHERE id = ?").run(now, now, sessionId);
}

// -------------------------------------------------------------------- leases

export function getActiveLease(db: Database, sessionId: string): LeaseRow | null {
  return (
    (db
      .query("SELECT * FROM leases WHERE session_id = ? AND released_at IS NULL ORDER BY acquired_at DESC LIMIT 1")
      .get(sessionId) as LeaseRow | null) ?? null
  );
}

export function acquireLease(
  db: Database,
  input: { sessionId: string; ownerId: string; ttlMs: number; now: number },
): LeaseRow | null {
  return tx(db, () => {
    const existing = getActiveLease(db, input.sessionId);
    if (existing) {
      if (existing.expires_at > input.now) return null;
      db.query("UPDATE leases SET released_at = ?, updated_at = ? WHERE id = ?").run(input.now, input.now, existing.id);
    }
    const id = ulid();
    db.query(
      `INSERT INTO leases (id, session_id, owner_id, acquired_at, heartbeat_at, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.sessionId, input.ownerId, input.now, input.now, input.now + input.ttlMs, input.now, input.now);
    return db.query("SELECT * FROM leases WHERE id = ?").get(id) as LeaseRow;
  });
}

export function heartbeatLease(
  db: Database,
  input: { leaseId: string; ownerId: string; ttlMs: number; now: number },
): boolean {
  const result = db
    .query(
      `UPDATE leases SET heartbeat_at = ?, expires_at = ?, updated_at = ?
       WHERE id = ? AND owner_id = ? AND released_at IS NULL AND expires_at > ?`,
    )
    .run(input.now, input.now + input.ttlMs, input.now, input.leaseId, input.ownerId, input.now);
  return result.changes === 1;
}

export function releaseLease(db: Database, leaseId: string, now: number): boolean {
  return (
    db
      .query("UPDATE leases SET released_at = ?, updated_at = ? WHERE id = ? AND released_at IS NULL")
      .run(now, now, leaseId).changes === 1
  );
}

export function ownsLease(db: Database, sessionId: string, ownerId: string, now: number): boolean {
  const lease = getActiveLease(db, sessionId);
  return !!lease && lease.owner_id === ownerId && lease.expires_at > now;
}

export function expireLeases(db: Database, now: number): LeaseRow[] {
  return tx(db, () => {
    const expired = db
      .query("SELECT * FROM leases WHERE released_at IS NULL AND expires_at <= ?")
      .all(now) as LeaseRow[];
    for (const lease of expired) {
      db.query("UPDATE leases SET released_at = ?, updated_at = ? WHERE id = ?").run(now, now, lease.id);
    }
    return expired;
  });
}

// --------------------------------------------------------------------- plans

export interface StepInput {
  key: string;
  title: string;
  description: string;
  acceptance?: unknown[];
  dependsOn?: string[];
  priority?: number;
  maxAttempts?: number;
  /** Preferred model for this step, when the runtime can switch. */
  model?: string;
  /** Runtime adapter id for this step, when a workspace has more than one. */
  runtime?: string;
  /** Expand this step into its own child plan before doing any work. */
  delegate?: {
    title: string;
    goal: string;
    steps: StepInput[];
    /** What the child is for; it selects a model role. */
    kind?: "explore" | "review" | "implement" | "test";
    /** How much model the child needs. */
    tier?: "small" | "standard" | "large";
  };
  /** After acceptance passes, require an independent verdict against this rubric. */
  verifyWith?: { rubric: string; maxAttempts?: number };
}

export function validatePlanSteps(steps: StepInput[]): void {
  if (steps.length === 0) throw new ConductorError("invalid_input", "a plan needs at least one step");
  const keys = new Set<string>();
  for (const step of steps) {
    if (!step.key.trim()) throw new ConductorError("invalid_input", "step key is required");
    if (keys.has(step.key)) throw new ConductorError("invalid_input", `duplicate step key: ${step.key}`);
    keys.add(step.key);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn ?? []) {
      if (!keys.has(dep)) throw new ConductorError("invalid_input", `unknown dependency ${dep} on step ${step.key}`);
    }
  }
  const byKey = new Map(steps.map((s) => [s.key, s]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string): void => {
    if (visited.has(key)) return;
    if (visiting.has(key)) throw new ConductorError("invalid_input", `dependency cycle at ${key}`);
    visiting.add(key);
    for (const dep of byKey.get(key)?.dependsOn ?? []) visit(dep);
    visiting.delete(key);
    visited.add(key);
  };
  for (const step of steps) visit(step.key);
}

export function createPlan(
  db: Database,
  input: {
    sessionId: string;
    title: string;
    goal: string;
    steps: StepInput[];
    budgetId?: string | null;
    finalCheck?: unknown[] | null;
    parentPlanId?: string | null;
    parentStepId?: string | null;
    author?: string;
    reason?: string;
    now: number;
  },
): PlanRow {
  return tx(db, () => {
    validatePlanSteps(input.steps);
    const id = ulid();
    const finalCheck = input.finalCheck && input.finalCheck.length > 0 ? toJson(input.finalCheck) : null;
    db.query(
      `INSERT INTO plans (id, session_id, version, title, goal, status, budget_id, parent_plan_id, parent_step_id, final_check_json, final_check_status, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.sessionId,
      input.title,
      input.goal,
      input.budgetId ?? null,
      input.parentPlanId ?? null,
      input.parentStepId ?? null,
      finalCheck,
      finalCheck ? "pending" : "none",
      input.now,
      input.now,
    );
    db.query(
      `INSERT INTO plan_versions (id, plan_id, version, diff_json, author, reason, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
    ).run(
      ulid(),
      id,
      toJson({ steps: input.steps }),
      input.author ?? "system",
      input.reason ?? "initial plan",
      input.now,
      input.now,
    );
    for (const step of input.steps) {
      const stepId = ulid();
      db.query(
        `INSERT INTO steps (id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json,
           status, priority, max_attempts, attempt_count, model, runtime, delegate_json, verifier_json, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      ).run(
        stepId,
        id,
        step.key,
        step.title,
        step.description,
        toJson(step.acceptance ?? []),
        toJson(step.dependsOn ?? []),
        step.priority ?? 0,
        step.maxAttempts ?? 3,
        step.model ?? null,
        step.runtime ?? null,
        step.delegate ? toJson(step.delegate) : null,
        step.verifyWith ? toJson(step.verifyWith) : null,
        input.now,
        input.now,
      );
      indexFor(db, "step", stepId, `${step.title} ${step.description}`, input.now);
    }
    indexFor(db, "plan", id, `${input.title} ${input.goal}`, input.now);
    refreshReadySteps(db, id, input.now);
    audit(db, input.now, input.author ?? "system", "plan.created", "plan", id, undefined, { title: input.title });
    return getPlan(db, id)!;
  });
}

export function getPlan(db: Database, id: string): PlanRow | null {
  return (db.query("SELECT * FROM plans WHERE id = ?").get(id) as PlanRow | null) ?? null;
}

export function listPlans(db: Database, status?: PlanStatus): PlanRow[] {
  if (status) return db.query("SELECT * FROM plans WHERE status = ? ORDER BY created_at").all(status) as PlanRow[];
  return db.query("SELECT * FROM plans ORDER BY created_at").all() as PlanRow[];
}

export function getPlanSteps(db: Database, planId: string, version?: number): StepRow[] {
  const plan = getPlan(db, planId);
  if (!plan) return [];
  return db
    .query("SELECT * FROM steps WHERE plan_id = ? AND plan_version = ? ORDER BY priority DESC, created_at")
    .all(planId, version ?? plan.version) as StepRow[];
}

export function getStep(db: Database, id: string): StepRow | null {
  return (db.query("SELECT * FROM steps WHERE id = ?").get(id) as StepRow | null) ?? null;
}

export function getStepByKey(db: Database, planId: string, key: string): StepRow | null {
  const plan = getPlan(db, planId);
  if (!plan) return null;
  return (
    (db
      .query("SELECT * FROM steps WHERE plan_id = ? AND plan_version = ? AND key = ?")
      .get(planId, plan.version, key) as StepRow | null) ?? null
  );
}

export function submitPlan(db: Database, planId: string, now: number): PlanRow {
  const ok = transition(db, "plans", planId, ["draft"], "awaiting_approval", {}, now);
  if (!ok) throw new ConductorError("conflict", "plan is not a draft");
  audit(db, now, "system", "plan.submitted", "plan", planId);
  return getPlan(db, planId)!;
}

export function activatePlan(db: Database, planId: string, now: number): PlanRow {
  const ok = transition(db, "plans", planId, ["awaiting_approval", "paused"], "active", {}, now);
  if (!ok) throw new ConductorError("conflict", "plan cannot be activated from its current state");
  refreshReadySteps(db, planId, now);
  audit(db, now, "system", "plan.activated", "plan", planId);
  return getPlan(db, planId)!;
}

export function pausePlan(db: Database, planId: string, now: number, reason?: string): PlanRow {
  transition(db, "plans", planId, ["active"], "paused", {}, now);
  audit(db, now, "system", "plan.paused", "plan", planId, undefined, { reason });
  return getPlan(db, planId)!;
}

export function resumePlan(db: Database, planId: string, now: number): PlanRow {
  const ok = transition(db, "plans", planId, ["paused"], "active", {}, now);
  if (!ok) throw new ConductorError("conflict", "plan is not paused");
  refreshReadySteps(db, planId, now);
  audit(db, now, "system", "plan.resumed", "plan", planId);
  return getPlan(db, planId)!;
}

export function cancelPlan(db: Database, planId: string, now: number, reason?: string): PlanRow {
  return tx(db, () => {
    transition(
      db,
      "plans",
      planId,
      ["draft", "awaiting_approval", "active", "paused", "blocked"],
      "cancelled",
      {},
      now,
    );
    for (const step of getPlanSteps(db, planId)) {
      if (["pending", "ready", "running", "verifying", "repairing"].includes(step.status)) {
        transition(db, "steps", step.id, [step.status], "cancelled", {}, now);
      }
    }
    db.query(
      "UPDATE runs SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE step_id IN (SELECT id FROM steps WHERE plan_id = ?) AND status IN ('queued','running','uncertain')",
    ).run(now, now, planId);
    // A pending approval for a cancelled plan can never be acted on.
    db.query("UPDATE approvals SET status = 'cancelled', updated_at = ? WHERE plan_id = ? AND status = 'pending'").run(
      now,
      planId,
    );
    audit(db, now, "system", "plan.cancelled", "plan", planId, undefined, { reason });
    return getPlan(db, planId)!;
  });
}

export function refreshReadySteps(db: Database, planId: string, now: number): string[] {
  return tx(db, () => {
    const steps = getPlanSteps(db, planId);
    const byKey = new Map(steps.map((s) => [s.key, s]));
    const ready: string[] = [];
    for (const step of steps) {
      if (step.status !== "pending") continue;
      const deps = parseJson<string[]>(step.depends_on_json, []);
      const depsDone = deps.every((dep) => byKey.get(dep)?.status === "done");
      if (depsDone && transition(db, "steps", step.id, ["pending"], "ready", {}, now)) ready.push(step.id);
    }
    return ready;
  });
}

export function evaluatePlan(
  db: Database,
  planId: string,
  now: number,
  options: { blockOnBlocked?: boolean } = {},
): PlanStatus {
  return tx(db, () => {
    const plan = getPlan(db, planId);
    if (!plan) throw new ConductorError("not_found", `plan ${planId}`);
    const steps = getPlanSteps(db, planId);
    const blocked = steps.filter((s) => s.status === "blocked");
    const unfinished = steps.filter((s) =>
      ["pending", "ready", "running", "verifying", "repairing"].includes(s.status),
    );
    if (blocked.length > 0 && options.blockOnBlocked !== false) {
      transition(db, "plans", planId, ["active"], "blocked", {}, now);
      return getPlan(db, planId)!.status;
    }
    // A plan with an unrun final gate is not done, even when every step is.
    const gatePending = plan.final_check_status === "pending";
    if (
      !gatePending &&
      unfinished.length === 0 &&
      blocked.length === 0 &&
      steps.every((s) => s.status === "done" || s.status === "cancelled")
    ) {
      transition(db, "plans", planId, ["active", "blocked", "paused"], "done", { completed_at: now }, now);
      return getPlan(db, planId)!.status;
    }
    return plan.status;
  });
}

export function setFinalCheckStatus(
  db: Database,
  planId: string,
  status: "pending" | "passed" | "failed",
  now: number,
): void {
  db.query("UPDATE plans SET final_check_status = ?, updated_at = ? WHERE id = ?").run(status, now, planId);
}

// --------------------------------------------------------------------- steps

export function blockStep(db: Database, stepId: string, now: number, reason?: string): StepRow {
  const step = getStep(db, stepId);
  if (!step) throw new ConductorError("not_found", `step ${stepId}`);
  const ok = transition(
    db,
    "steps",
    stepId,
    ["pending", "ready", "running", "verifying", "repairing"],
    "blocked",
    {},
    now,
  );
  if (!ok) throw new ConductorError("conflict", `step is ${step.status}`);
  audit(db, now, "system", "step.blocked", "step", stepId, undefined, { reason });
  return getStep(db, stepId)!;
}

export function unblockStep(db: Database, stepId: string, now: number): StepRow {
  const ok = transition(db, "steps", stepId, ["blocked"], "ready", {}, now);
  if (!ok) throw new ConductorError("conflict", "step is not blocked");
  const step = getStep(db, stepId)!;
  // Unblocking after an external outage must give the step a chance to run:
  // without one more attempt, "ready" would still be undispatchable.
  db.query(
    "UPDATE steps SET max_attempts = CASE WHEN attempt_count >= max_attempts THEN attempt_count + 1 ELSE max_attempts END WHERE id = ?",
  ).run(stepId);
  // A plan blocked only by this step must come back to life, or the ready step
  // can never dispatch.
  const stillBlocked = db
    .query("SELECT COUNT(*) AS n FROM steps WHERE plan_id = ? AND plan_version = ? AND status = 'blocked'")
    .get(step.plan_id, step.plan_version) as { n: number };
  if (stillBlocked.n === 0) {
    transition(db, "plans", step.plan_id, ["blocked"], "active", {}, now);
  }
  audit(db, now, "system", "step.unblocked", "step", stepId);
  return step;
}

export function completeStepManually(db: Database, stepId: string, now: number): StepRow {
  const step = getStep(db, stepId);
  if (!step) throw new ConductorError("not_found", `step ${stepId}`);
  const ok = transition(
    db,
    "steps",
    stepId,
    ["pending", "ready", "running", "verifying", "repairing", "blocked"],
    "done",
    {},
    now,
  );
  if (!ok) throw new ConductorError("conflict", `step is ${step.status}`);
  db.query(
    "UPDATE runs SET status = 'cancelled', ended_at = ?, updated_at = ? WHERE step_id = ? AND status IN ('queued','running','uncertain')",
  ).run(now, now, stepId);
  refreshReadySteps(db, step.plan_id, now);
  evaluatePlan(db, step.plan_id, now);
  audit(db, now, "system", "step.done_manually", "step", stepId);
  return getStep(db, stepId)!;
}

// ---------------------------------------------------------------------- runs

export function getRun(db: Database, id: string): RunRow | null {
  return (db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null) ?? null;
}

export function getLatestRunForStep(db: Database, stepId: string): RunRow | null {
  return (
    (db.query("SELECT * FROM runs WHERE step_id = ? ORDER BY attempt DESC LIMIT 1").get(stepId) as RunRow | null) ??
    null
  );
}

export function getActiveRunForSession(db: Database, sessionId: string): RunRow | null {
  return (
    (db
      .query(
        "SELECT * FROM runs WHERE session_id = ? AND status IN ('queued','running','uncertain') ORDER BY created_at DESC LIMIT 1",
      )
      .get(sessionId) as RunRow | null) ?? null
  );
}

export function listRuns(db: Database, status?: RunStatus): RunRow[] {
  if (status) return db.query("SELECT * FROM runs WHERE status = ? ORDER BY created_at").all(status) as RunRow[];
  return db.query("SELECT * FROM runs ORDER BY created_at").all() as RunRow[];
}

export function beginStepAttempt(db: Database, input: { stepId: string; sessionId: string; now: number }): RunRow {
  return tx(db, () => {
    const step = getStep(db, input.stepId);
    if (!step) throw new ConductorError("not_found", `step ${input.stepId}`);
    if (step.status !== "ready" && step.status !== "repairing") {
      throw new ConductorError("conflict", `step is ${step.status}`);
    }
    if (step.attempt_count >= step.max_attempts) {
      throw new ConductorError("conflict", "step has exhausted its attempts");
    }
    const attempt = step.attempt_count + 1;
    const ok = transition(db, "steps", step.id, [step.status], "running", { attempt_count: attempt }, input.now);
    if (!ok) throw new ConductorError("conflict", "lost the step race");
    const runId = ulid();
    db.query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?)`,
    ).run(runId, step.id, input.sessionId, attempt, input.now, input.now);
    return getRun(db, runId)!;
  });
}

export function appendAttempt(
  db: Database,
  input: { runId: string; number: number; promptHash: string; now: number },
): AttemptRow {
  const id = ulid();
  db.query(
    `INSERT INTO attempts (id, run_id, number, prompt_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, input.runId, input.number, input.promptHash, input.now, input.now);
  return db.query("SELECT * FROM attempts WHERE id = ?").get(id) as AttemptRow;
}

export function markRunRunning(db: Database, runId: string, now: number): RunRow {
  const ok = transition(db, "runs", runId, ["queued"], "running", { started_at: now }, now);
  if (!ok) throw new ConductorError("conflict", "run is not queued");
  return getRun(db, runId)!;
}

export function finishRun(
  db: Database,
  runId: string,
  status: "succeeded" | "failed" | "uncertain" | "cancelled",
  options: {
    now: number;
    exitCode?: number | null;
    summary?: string | null;
    tokenUsage?: unknown;
    retryable?: boolean;
    failure?: unknown;
  },
): { run: RunRow; step: StepRow } {
  return tx(db, () => {
    const run = getRun(db, runId);
    if (!run) throw new ConductorError("not_found", `run ${runId}`);
    if (run.status === status) return { run, step: getStep(db, run.step_id)! };
    const from = status === "uncertain" ? ["queued", "running"] : ["queued", "running", "uncertain"];
    const ok = transition(
      db,
      "runs",
      runId,
      from,
      status,
      {
        ended_at: status === "uncertain" ? null : options.now,
        exit_code: options.exitCode ?? null,
        summary: options.summary ?? null,
        token_usage_json: options.tokenUsage === undefined ? null : toJson(options.tokenUsage),
      },
      options.now,
    );
    if (!ok) throw new ConductorError("conflict", `run is ${run.status}`);
    const step = getStep(db, run.step_id)!;
    if (status === "succeeded") {
      transition(db, "steps", step.id, ["running"], "verifying", {}, options.now);
    } else if (status === "failed") {
      const retryable = options.retryable !== false;
      if (retryable && step.attempt_count < step.max_attempts) {
        transition(db, "steps", step.id, ["running"], "repairing", {}, options.now);
      } else {
        transition(db, "steps", step.id, ["running"], "blocked", {}, options.now);
      }
    } else if (status === "cancelled") {
      if (step.attempt_count < step.max_attempts) {
        transition(db, "steps", step.id, ["running"], "ready", {}, options.now);
      } else {
        transition(db, "steps", step.id, ["running"], "blocked", {}, options.now);
      }
    }
    // A step that just blocked must block its plan too, or the campaign never
    // plans a repair. The verification path does this; the run path must too.
    if (getStep(db, step.id)?.status === "blocked") evaluatePlan(db, step.plan_id, options.now);
    audit(
      db,
      options.now,
      "system",
      `run.${status}`,
      "run",
      runId,
      { status: run.status },
      { status, failure: options.failure },
    );
    return { run: getRun(db, runId)!, step: getStep(db, run.step_id)! };
  });
}

export function completeVerification(
  db: Database,
  input: { stepId: string; passed: boolean; retryable?: boolean; now: number; failure?: unknown },
): StepRow {
  return tx(db, () => {
    const step = getStep(db, input.stepId);
    if (!step) throw new ConductorError("not_found", `step ${input.stepId}`);
    if (step.status !== "verifying") throw new ConductorError("conflict", `step is ${step.status}`);
    let next: StepStatus;
    if (input.passed) {
      next = "done";
    } else if ((input.retryable ?? true) && step.attempt_count < step.max_attempts) {
      next = "repairing";
    } else {
      next = "blocked";
    }
    transition(db, "steps", step.id, ["verifying"], next, {}, input.now);
    audit(db, input.now, "system", "step.verified", "step", step.id, undefined, {
      passed: input.passed,
      next,
      failure: input.failure,
    });
    if (next === "done") {
      refreshReadySteps(db, step.plan_id, input.now);
      evaluatePlan(db, step.plan_id, input.now);
    } else if (next === "blocked") {
      evaluatePlan(db, step.plan_id, input.now);
    }
    return getStep(db, step.id)!;
  });
}

// ----------------------------------------------------------------- approvals

export function createApproval(
  db: Database,
  input: {
    sessionId?: string | null;
    planId?: string | null;
    stepId?: string | null;
    runId?: string | null;
    kind: string;
    payload: unknown;
    channel: string;
    expiresAt: number;
    tokenHash?: string | null;
    now: number;
  },
): ApprovalRow {
  const id = ulid();
  db.query(
    `INSERT INTO approvals (id, session_id, plan_id, step_id, run_id, kind, payload_json, status, channel,
       token_hash, requested_at, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.sessionId ?? null,
    input.planId ?? null,
    input.stepId ?? null,
    input.runId ?? null,
    input.kind,
    toJson(input.payload),
    input.channel,
    input.tokenHash ?? null,
    input.now,
    input.expiresAt,
    input.now,
    input.now,
  );
  audit(db, input.now, "system", "approval.requested", "approval", id, undefined, { kind: input.kind });
  return getApproval(db, id)!;
}

export function getApproval(db: Database, id: string): ApprovalRow | null {
  return (db.query("SELECT * FROM approvals WHERE id = ?").get(id) as ApprovalRow | null) ?? null;
}

export function listApprovals(db: Database, status?: ApprovalStatus): ApprovalRow[] {
  if (status)
    return db.query("SELECT * FROM approvals WHERE status = ? ORDER BY requested_at").all(status) as ApprovalRow[];
  return db.query("SELECT * FROM approvals ORDER BY requested_at").all() as ApprovalRow[];
}

export function decideApproval(
  db: Database,
  input: { id: string; decision: "approved" | "denied"; decidedBy: string; reason?: string; now: number },
): ApprovalRow {
  const result = db
    .query(
      `UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, reason = ?, updated_at = ?
       WHERE id = ? AND status = 'pending' AND expires_at > ?`,
    )
    .run(input.decision, input.now, input.decidedBy, input.reason ?? null, input.now, input.id, input.now);
  if (result.changes !== 1) throw new ConductorError("conflict", "approval is not pending or has expired");
  audit(db, input.now, input.decidedBy, `approval.${input.decision}`, "approval", input.id, undefined, {
    reason: input.reason,
  });
  return getApproval(db, input.id)!;
}

export function expireApprovals(db: Database, now: number): number {
  return db
    .query("UPDATE approvals SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at <= ?")
    .run(now, now).changes;
}

// --------------------------------------------------------------------- tasks

export function upsertTask(
  db: Database,
  input: {
    source: string;
    sourceId: string;
    title: string;
    body?: string | null;
    url?: string | null;
    priority?: number;
    dedupeKey: string;
    now: number;
  },
): { task: TaskRow; inserted: boolean } {
  return tx(db, () => {
    const id = ulid();
    const result = db
      .query(
        `INSERT OR IGNORE INTO tasks (id, source, source_id, title, body, url, status, priority, dedupe_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.source,
        input.sourceId,
        input.title,
        input.body ?? null,
        input.url ?? null,
        input.priority ?? 0,
        input.dedupeKey,
        input.now,
        input.now,
      );
    const task = db.query("SELECT * FROM tasks WHERE dedupe_key = ?").get(input.dedupeKey) as TaskRow;
    return { task, inserted: result.changes === 1 };
  });
}

export function getTask(db: Database, id: string): TaskRow | null {
  return (db.query("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | null) ?? null;
}

export function listTasks(db: Database, status?: TaskStatus): TaskRow[] {
  if (status)
    return db.query("SELECT * FROM tasks WHERE status = ? ORDER BY priority DESC, created_at").all(status) as TaskRow[];
  return db.query("SELECT * FROM tasks ORDER BY priority DESC, created_at").all() as TaskRow[];
}

export function setTaskStatus(
  db: Database,
  id: string,
  status: TaskStatus,
  now: number,
  planId?: string | null,
): TaskRow {
  db.query("UPDATE tasks SET status = ?, plan_id = COALESCE(?, plan_id), updated_at = ? WHERE id = ?").run(
    status,
    planId ?? null,
    now,
    id,
  );
  return getTask(db, id)!;
}

// -------------------------------------------------------------------- budgets

export function ensureBudget(
  db: Database,
  input: {
    scope: "workspace" | "plan" | "day";
    scopeId: string;
    period: string;
    limits?: { maxTokens?: number; maxMinutes?: number; maxAttempts?: number; maxConcurrent?: number };
    now: number;
  },
): BudgetRow {
  return tx(db, () => {
    const existing = db
      .query("SELECT * FROM budgets WHERE scope = ? AND scope_id = ? AND period = ?")
      .get(input.scope, input.scopeId, input.period) as BudgetRow | null;
    if (existing) return existing;
    const id = ulid();
    db.query(
      `INSERT INTO budgets (id, scope, scope_id, period, max_tokens, max_minutes, max_attempts, max_concurrent, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.scope,
      input.scopeId,
      input.period,
      input.limits?.maxTokens ?? null,
      input.limits?.maxMinutes ?? null,
      input.limits?.maxAttempts ?? null,
      input.limits?.maxConcurrent ?? null,
      input.now,
      input.now,
    );
    return db.query("SELECT * FROM budgets WHERE id = ?").get(id) as BudgetRow;
  });
}

export function getBudget(db: Database, id: string): BudgetRow | null {
  return (db.query("SELECT * FROM budgets WHERE id = ?").get(id) as BudgetRow | null) ?? null;
}

export function getBudgetByScope(db: Database, scope: string, scopeId: string, period: string): BudgetRow | null {
  return (
    (db
      .query("SELECT * FROM budgets WHERE scope = ? AND scope_id = ? AND period = ?")
      .get(scope, scopeId, period) as BudgetRow | null) ?? null
  );
}

export function checkBudget(
  db: Database,
  budgetId: string,
  need: { tokens?: number; minutes?: number; attempts?: number; concurrent?: number },
): { ok: boolean; reason?: string } {
  const budget = getBudget(db, budgetId);
  if (!budget) return { ok: false, reason: "budget not found" };
  if (budget.max_tokens !== null && budget.used_tokens + (need.tokens ?? 0) > budget.max_tokens) {
    return { ok: false, reason: "token budget exhausted" };
  }
  if (budget.max_minutes !== null && budget.used_minutes + (need.minutes ?? 0) > budget.max_minutes) {
    return { ok: false, reason: "time budget exhausted" };
  }
  if (budget.max_attempts !== null && budget.used_attempts + (need.attempts ?? 1) > budget.max_attempts) {
    return { ok: false, reason: "attempt budget exhausted" };
  }
  if (budget.max_concurrent !== null && (need.concurrent ?? 0) >= budget.max_concurrent) {
    return { ok: false, reason: "concurrency limit reached" };
  }
  return { ok: true };
}

export function chargeBudget(
  db: Database,
  budgetId: string,
  usage: { tokens?: number; minutes?: number; attempts?: number },
  now: number,
): void {
  db.query(
    `UPDATE budgets SET used_tokens = used_tokens + ?, used_minutes = used_minutes + ?, used_attempts = used_attempts + ?, updated_at = ?
     WHERE id = ?`,
  ).run(usage.tokens ?? 0, usage.minutes ?? 0, usage.attempts ?? 0, now, budgetId);
}

export function recordBudgetLedger(
  db: Database,
  input: { budgetId: string; runId?: string | null; tokens: number; minutes: number; cost: number; now: number },
): void {
  db.query(
    `INSERT INTO budget_ledger (id, budget_id, run_id, tokens, minutes, cost, recorded_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ulid(),
    input.budgetId,
    input.runId ?? null,
    input.tokens,
    input.minutes,
    input.cost,
    input.now,
    input.now,
    input.now,
  );
}

export function listBudgets(db: Database): BudgetRow[] {
  return db.query("SELECT * FROM budgets ORDER BY created_at").all() as BudgetRow[];
}

// --------------------------------------------------------------------- outbox

export function enqueueOutbox(
  db: Database,
  input: { topic: string; payload: unknown; dedupeKey?: string; availableAt?: number; now: number },
): boolean {
  const result = db
    .query(
      `INSERT OR IGNORE INTO outbox (id, topic, payload_json, status, attempts, available_at, dedupe_key, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    )
    .run(
      ulid(),
      input.topic,
      toJson(input.payload),
      input.availableAt ?? input.now,
      input.dedupeKey ?? null,
      input.now,
      input.now,
    );
  return result.changes === 1;
}

export function getOutbox(db: Database, id: string): OutboxRow | null {
  return (db.query("SELECT * FROM outbox WHERE id = ?").get(id) as OutboxRow | null) ?? null;
}

export function claimOutbox(db: Database, input: { now: number; lockMs: number }): OutboxRow | null {
  return tx(db, () => {
    const row = db
      .query("SELECT * FROM outbox WHERE status = 'pending' AND available_at <= ? ORDER BY created_at LIMIT 1")
      .get(input.now) as OutboxRow | null;
    if (!row) return null;
    const result = db
      .query(
        "UPDATE outbox SET status = 'processing', locked_until = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(input.now + input.lockMs, input.now, row.id);
    if (result.changes !== 1) return null;
    return getOutbox(db, row.id)!;
  });
}

export function completeOutbox(db: Database, id: string, now: number): void {
  db.query("UPDATE outbox SET status = 'done', locked_until = NULL, updated_at = ? WHERE id = ?").run(now, id);
}

export function retryOutbox(
  db: Database,
  input: { id: string; error: string; availableAt: number; now: number; maxAttempts: number },
): "pending" | "failed" {
  const row = getOutbox(db, input.id);
  if (!row) return "failed";
  if (row.attempts >= input.maxAttempts) {
    db.query(
      "UPDATE outbox SET status = 'failed', last_error = ?, locked_until = NULL, updated_at = ? WHERE id = ?",
    ).run(input.error, input.now, input.id);
    return "failed";
  }
  db.query(
    "UPDATE outbox SET status = 'pending', last_error = ?, available_at = ?, locked_until = NULL, updated_at = ? WHERE id = ?",
  ).run(input.error, input.availableAt, input.now, input.id);
  return "pending";
}

export function recoverOutbox(db: Database, now: number): number {
  return db
    .query(
      "UPDATE outbox SET status = 'pending', locked_until = NULL, updated_at = ? WHERE status = 'processing' AND locked_until <= ?",
    )
    .run(now, now).changes;
}

export function listOutbox(db: Database, status?: OutboxRow["status"]): OutboxRow[] {
  if (status) return db.query("SELECT * FROM outbox WHERE status = ? ORDER BY created_at").all(status) as OutboxRow[];
  return db.query("SELECT * FROM outbox ORDER BY created_at").all() as OutboxRow[];
}

// --------------------------------------------------------------------- events

export function getEvent(db: Database, id: string): EventRow | null {
  return (db.query("SELECT * FROM events WHERE id = ?").get(id) as EventRow | null) ?? null;
}

export function listEvents(db: Database, limit = 100): EventRow[] {
  return db.query("SELECT * FROM events ORDER BY received_at DESC LIMIT ?").all(limit) as EventRow[];
}

export function ingestEvent(
  db: Database,
  input: {
    source: string;
    sourceEventId: string;
    type: string;
    payload: unknown;
    receivedAt?: number;
    /** The Conductor session this event belongs to, when it is known. */
    sessionId?: string | null;
    now: number;
  },
): { inserted: boolean; event: EventRow } {
  return tx(db, () => {
    const dedupeKey = `${input.source}:${input.sourceEventId}`;
    const id = ulid();
    const result = db
      .query(
        `INSERT OR IGNORE INTO events (id, source, source_event_id, type, payload_json, received_at, dedupe_key, status, session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(
        id,
        input.source,
        input.sourceEventId,
        input.type,
        toJson(input.payload),
        input.receivedAt ?? input.now,
        dedupeKey,
        input.sessionId ?? null,
        input.now,
        input.now,
      );
    if (result.changes === 1) {
      indexFor(db, "event", id, `${input.type} ${toJson(input.payload).slice(0, 500)}`, input.now);
    }
    if (result.changes === 0) {
      return {
        inserted: false,
        event: db.query("SELECT * FROM events WHERE dedupe_key = ?").get(dedupeKey) as EventRow,
      };
    }
    enqueueOutbox(db, {
      topic: `event:${input.type}`,
      payload: { eventId: id },
      dedupeKey: `outbox:event:${dedupeKey}`,
      now: input.now,
    });
    return { inserted: true, event: getEvent(db, id)! };
  });
}

export function markEventProcessed(db: Database, eventId: string, now: number): void {
  db.query("UPDATE events SET status = 'processed', processed_at = ?, updated_at = ? WHERE id = ?").run(
    now,
    now,
    eventId,
  );
}

export function markEventFailed(db: Database, eventId: string, error: string, now: number): void {
  db.query("UPDATE events SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?").run(error, now, eventId);
}

// ------------------------------------------------------------------ artifacts

export function recordArtifact(
  db: Database,
  input: { runId?: string | null; kind: string; path: string; bytes: number; sha256: string; now: number },
): ArtifactRow {
  const id = ulid();
  db.query(
    `INSERT INTO artifacts (id, run_id, kind, path, bytes, sha256, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.runId ?? null, input.kind, input.path, input.bytes, input.sha256, input.now, input.now);
  return db.query("SELECT * FROM artifacts WHERE id = ?").get(id) as ArtifactRow;
}

export function listArtifacts(db: Database, runId?: string): ArtifactRow[] {
  if (runId)
    return db.query("SELECT * FROM artifacts WHERE run_id = ? ORDER BY created_at").all(runId) as ArtifactRow[];
  return db.query("SELECT * FROM artifacts ORDER BY created_at").all() as ArtifactRow[];
}

// ------------------------------------------------------- integration cursors

export function getIntegrationCursor(db: Database, integration: string): string | null {
  const row = db.query("SELECT cursor FROM integration_cursors WHERE integration = ?").get(integration) as {
    cursor: string | null;
  } | null;
  return row?.cursor ?? null;
}

export function setIntegrationCursor(db: Database, integration: string, cursor: string, now: number): void {
  const existing = db.query("SELECT id FROM integration_cursors WHERE integration = ?").get(integration) as {
    id: string;
  } | null;
  if (existing) {
    db.query("UPDATE integration_cursors SET cursor = ?, updated_at = ? WHERE id = ?").run(cursor, now, existing.id);
  } else {
    db.query(
      "INSERT INTO integration_cursors (id, integration, cursor, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(ulid(), integration, cursor, now, now);
  }
}

// -------------------------------------------------------------------- policies

export function upsertPolicy(
  db: Database,
  input: { workspaceId: string; name: string; rules: unknown; enabled?: boolean; now: number },
): void {
  const existing = db
    .query("SELECT id FROM policies WHERE workspace_id = ? AND name = ?")
    .get(input.workspaceId, input.name) as { id: string } | null;
  if (existing) {
    db.query("UPDATE policies SET rules_json = ?, enabled = ?, updated_at = ? WHERE id = ?").run(
      toJson(input.rules),
      input.enabled === false ? 0 : 1,
      input.now,
      existing.id,
    );
  } else {
    db.query(
      "INSERT INTO policies (id, workspace_id, name, rules_json, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      ulid(),
      input.workspaceId,
      input.name,
      toJson(input.rules),
      input.enabled === false ? 0 : 1,
      input.now,
      input.now,
    );
  }
}

export function listPolicies(
  db: Database,
  workspaceId: string,
): { id: string; name: string; rules_json: string; enabled: number }[] {
  return db
    .query("SELECT id, name, rules_json, enabled FROM policies WHERE workspace_id = ? ORDER BY name")
    .all(workspaceId) as { id: string; name: string; rules_json: string; enabled: number }[];
}

// ------------------------------------------------------------------- counters

export function countRunningRuns(db: Database, planId?: string): number {
  if (planId) {
    const row = db
      .query(
        "SELECT COUNT(*) AS n FROM runs r JOIN steps s ON s.id = r.step_id WHERE r.status = 'running' AND s.plan_id = ?",
      )
      .get(planId) as { n: number };
    return row.n;
  }
  return (db.query("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'").get() as { n: number }).n;
}

/** Running runs across every plan in one workspace, for the concurrency cap. */
export function countRunningRunsForWorkspace(db: Database, workspaceId: string): number {
  const row = db
    .query(
      `SELECT COUNT(*) AS n FROM runs r
       JOIN steps s ON s.id = r.step_id
       JOIN plans p ON p.id = s.plan_id
       JOIN sessions se ON se.id = p.session_id
       WHERE r.status = 'running' AND se.workspace_id = ?`,
    )
    .get(workspaceId) as { n: number };
  return row.n;
}

export function countStepsByStatus(db: Database, planId: string): Record<string, number> {
  const rows = db
    .query(
      "SELECT status, COUNT(*) AS n FROM steps WHERE plan_id = ? AND plan_version = (SELECT version FROM plans WHERE id = ?) GROUP BY status",
    )
    .all(planId, planId) as { status: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}
