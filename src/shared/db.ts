import { Database } from "bun:sqlite";
import { row as rowOf, rows as rowsOf } from "#src/shared/core.ts";
export { Database };

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

const V1_SCHEMA = `
CREATE TABLE schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE workspaces (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  root_path   TEXT NOT NULL,
  policy_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(policy_json)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_workspaces_root_path ON workspaces(root_path);

CREATE TABLE sessions (
  id                        TEXT PRIMARY KEY,
  workspace_id              TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  runtime                   TEXT NOT NULL CHECK (runtime IN ('opencode','t3code','generic-http')),
  runtime_session_id        TEXT NOT NULL,
  mode                      TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('off','auto','on')),
  classification_score      INTEGER CHECK (classification_score BETWEEN 0 AND 100),
  classification_reasons_json TEXT CHECK (classification_reasons_json IS NULL OR json_valid(classification_reasons_json)),
  classification_decision   TEXT CHECK (classification_decision IN ('ephemeral','ask','propose','attached','declined','promoted','detached','disabled')),
  classification_request_hash TEXT,
  classifier_version        TEXT,
  classified_at             INTEGER,
  attached_at               INTEGER,
  detached_at               INTEGER,
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_sessions_runtime_session ON sessions(runtime, runtime_session_id);
CREATE INDEX ix_sessions_workspace ON sessions(workspace_id);
CREATE INDEX ix_sessions_mode ON sessions(mode);
CREATE INDEX ix_sessions_decision ON sessions(classification_decision);

CREATE TABLE leases (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  owner_id    TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  released_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_leases_active_session ON leases(session_id) WHERE released_at IS NULL;
CREATE INDEX ix_leases_owner ON leases(owner_id);
CREATE INDEX ix_leases_expires_at ON leases(expires_at) WHERE released_at IS NULL;

CREATE TABLE budgets (
  id             TEXT PRIMARY KEY,
  scope          TEXT NOT NULL CHECK (scope IN ('workspace','plan','day')),
  scope_id       TEXT NOT NULL,
  period         TEXT NOT NULL,
  max_tokens     INTEGER,
  max_minutes    INTEGER,
  max_attempts   INTEGER,
  max_concurrent INTEGER,
  used_tokens    INTEGER NOT NULL DEFAULT 0,
  used_minutes   INTEGER NOT NULL DEFAULT 0,
  used_attempts  INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_budgets_scope_period ON budgets(scope, scope_id, period);

CREATE TABLE plans (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL DEFAULT 1,
  title        TEXT NOT NULL,
  goal         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('draft','awaiting_approval','active','paused','blocked','done','cancelled')),
  budget_id    TEXT REFERENCES budgets(id) ON DELETE SET NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX ix_plans_session ON plans(session_id);
CREATE INDEX ix_plans_status ON plans(status);

CREATE TABLE plan_versions (
  id         TEXT PRIMARY KEY,
  plan_id    TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL,
  diff_json  TEXT NOT NULL CHECK (json_valid(diff_json)),
  author     TEXT NOT NULL,
  reason     TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_plan_versions_plan_version ON plan_versions(plan_id, version);

CREATE TABLE steps (
  id             TEXT PRIMARY KEY,
  plan_id        TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  plan_version   INTEGER NOT NULL,
  key            TEXT NOT NULL,
  title          TEXT NOT NULL,
  description    TEXT NOT NULL,
  acceptance_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(acceptance_json)),
  depends_on_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on_json)),
  status         TEXT NOT NULL CHECK (status IN ('pending','ready','running','verifying','done','repairing','blocked','cancelled')),
  priority       INTEGER NOT NULL DEFAULT 0,
  max_attempts   INTEGER NOT NULL DEFAULT 3,
  attempt_count  INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_steps_plan_version_key ON steps(plan_id, plan_version, key);
CREATE INDEX ix_steps_plan_status ON steps(plan_id, status);
CREATE INDEX ix_steps_status_priority ON steps(status, priority);

CREATE TABLE runs (
  id              TEXT PRIMARY KEY,
  step_id         TEXT NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  attempt         INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','uncertain','cancelled')),
  started_at      INTEGER,
  ended_at        INTEGER,
  exit_code       INTEGER,
  summary         TEXT,
  token_usage_json TEXT CHECK (token_usage_json IS NULL OR json_valid(token_usage_json)),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_runs_step_attempt ON runs(step_id, attempt);
CREATE INDEX ix_runs_session_status ON runs(session_id, status);
CREATE INDEX ix_runs_status ON runs(status);

CREATE TABLE attempts (
  id           TEXT PRIMARY KEY,
  run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  number       INTEGER NOT NULL,
  prompt_hash  TEXT NOT NULL,
  result       TEXT,
  failure_json TEXT CHECK (failure_json IS NULL OR json_valid(failure_json)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_attempts_run_number ON attempts(run_id, number);

CREATE TABLE tasks (
  id         TEXT PRIMARY KEY,
  source     TEXT NOT NULL CHECK (source IN ('linear','sentry','slack','notion','github','manual')),
  source_id  TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT,
  url        TEXT,
  status     TEXT NOT NULL CHECK (status IN ('new','planned','in_progress','done','dropped')),
  priority   INTEGER NOT NULL DEFAULT 0,
  plan_id    TEXT REFERENCES plans(id) ON DELETE SET NULL,
  dedupe_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_tasks_source_source_id ON tasks(source, source_id);
CREATE UNIQUE INDEX ux_tasks_dedupe_key ON tasks(dedupe_key);
CREATE INDEX ix_tasks_status_priority ON tasks(status, priority);
CREATE INDEX ix_tasks_plan ON tasks(plan_id);

CREATE TABLE events (
  id              TEXT PRIMARY KEY,
  source          TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  type            TEXT NOT NULL,
  payload_json    TEXT NOT NULL CHECK (json_valid(payload_json)),
  received_at     INTEGER NOT NULL,
  processed_at    INTEGER,
  dedupe_key      TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','processed','failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_events_dedupe_key ON events(dedupe_key);
CREATE UNIQUE INDEX ux_events_source_event ON events(source, source_event_id);
CREATE INDEX ix_events_status_received ON events(status, received_at);

CREATE TABLE integration_cursors (
  id          TEXT PRIMARY KEY,
  integration TEXT NOT NULL,
  cursor      TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_integration_cursors_integration ON integration_cursors(integration);

CREATE TABLE approvals (
  id           TEXT PRIMARY KEY,
  session_id   TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  plan_id      TEXT REFERENCES plans(id) ON DELETE CASCADE,
  step_id      TEXT REFERENCES steps(id) ON DELETE CASCADE,
  run_id       TEXT REFERENCES runs(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('plan_approval','step_approval','permission_reply','merge_approval','budget_increase','destructive_action')),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status       TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired','cancelled')),
  channel      TEXT NOT NULL CHECK (channel IN ('cli','slack','t3code','mcp','http')),
  token_hash   TEXT,
  requested_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  decided_at   INTEGER,
  decided_by   TEXT,
  reason       TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX ix_approvals_status_expires ON approvals(status, expires_at);
CREATE INDEX ix_approvals_plan ON approvals(plan_id);
CREATE INDEX ix_approvals_session ON approvals(session_id);
CREATE UNIQUE INDEX ux_approvals_token_hash ON approvals(token_hash) WHERE token_hash IS NOT NULL;

CREATE TABLE budget_ledger (
  id          TEXT PRIMARY KEY,
  budget_id   TEXT NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  run_id      TEXT REFERENCES runs(id) ON DELETE SET NULL,
  tokens      INTEGER NOT NULL DEFAULT 0,
  minutes     INTEGER NOT NULL DEFAULT 0,
  cost        REAL NOT NULL DEFAULT 0,
  recorded_at INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX ix_budget_ledger_budget ON budget_ledger(budget_id);
CREATE INDEX ix_budget_ledger_run ON budget_ledger(run_id);

CREATE TABLE audit_log (
  id          TEXT PRIMARY KEY,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id   TEXT NOT NULL,
  before_json TEXT CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json  TEXT CHECK (after_json IS NULL OR json_valid(after_json)),
  at          INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX ix_audit_log_entity ON audit_log(entity_type, entity_id);
CREATE INDEX ix_audit_log_at ON audit_log(at);

CREATE TABLE artifacts (
  id         TEXT PRIMARY KEY,
  run_id     TEXT REFERENCES runs(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  path       TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  sha256     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ix_artifacts_run ON artifacts(run_id);
CREATE INDEX ix_artifacts_sha256 ON artifacts(sha256);

CREATE TABLE outbox (
  id           TEXT PRIMARY KEY,
  topic        TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  available_at INTEGER NOT NULL,
  locked_until INTEGER,
  last_error   TEXT,
  dedupe_key   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_outbox_dedupe_key ON outbox(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX ix_outbox_status_available ON outbox(status, available_at);

CREATE TABLE policies (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  rules_json   TEXT NOT NULL CHECK (json_valid(rules_json)),
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_policies_workspace_name ON policies(workspace_id, name);
CREATE INDEX ix_policies_workspace_enabled ON policies(workspace_id, enabled);
`;
const V2_CONTINUATION = `
ALTER TABLE sessions ADD COLUMN continuation_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN last_continuation_at INTEGER;
`;
const V3_FINAL_GATE = `
ALTER TABLE plans ADD COLUMN final_check_json TEXT CHECK (final_check_json IS NULL OR json_valid(final_check_json));
ALTER TABLE plans ADD COLUMN final_check_status TEXT NOT NULL DEFAULT 'none'
  CHECK (final_check_status IN ('none','pending','passed','failed'));
`;
const V4_STEP_MODEL = `
ALTER TABLE steps ADD COLUMN model TEXT;
`;
const V5_MODEL_HEALTH = `
CREATE TABLE model_health (
  model          TEXT PRIMARY KEY,
  failures       INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER,
  updated_at     INTEGER NOT NULL
);
`;

const V6_ESCALATION = `
ALTER TABLE steps ADD COLUMN escalated_at INTEGER;
`;

const V7_PLANNING_REQUESTS = `
CREATE TABLE planning_requests (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  task_id    TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  goal       TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('pending','draft_created','failed','cancelled')),
  plan_id    TEXT REFERENCES plans(id) ON DELETE SET NULL,
  run_id     TEXT,
  error      TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ix_planning_requests_status ON planning_requests(status);
CREATE INDEX ix_planning_requests_session ON planning_requests(session_id);
`;

import {
  V19_RUN_TRUTH,
  V20_STEP_TRUTH_STATUS,
  V21_TRUTH_EVENTS,
  V22_LIVE_WORKTREE,
  V23_DISPATCH_GATES,
  V24_PLAN_REF,
  V25_STRICT_TRUTH,
} from "#src/shared/truth-migrations.ts";

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "initial", sql: V1_SCHEMA },
  { version: 2, name: "session_continuation", sql: V2_CONTINUATION },
  { version: 3, name: "plan_final_gate", sql: V3_FINAL_GATE },
  { version: 4, name: "step_model", sql: V4_STEP_MODEL },
  { version: 5, name: "model_health", sql: V5_MODEL_HEALTH },
  { version: 6, name: "step_escalation", sql: V6_ESCALATION },
  { version: 7, name: "planning_requests", sql: V7_PLANNING_REQUESTS },
  {
    version: 8,
    name: "one_planning_request_per_task",
    sql: "CREATE UNIQUE INDEX ux_planning_requests_task ON planning_requests(task_id) WHERE task_id IS NOT NULL;",
  },
  { version: 9, name: "context_pressure", sql: "ALTER TABLE sessions ADD COLUMN force_handoff_at INTEGER;" },
  { version: 10, name: "step_runtime", sql: "ALTER TABLE steps ADD COLUMN runtime TEXT;" },
  {
    version: 11,
    name: "campaigns",
    sql: `
CREATE TABLE campaigns (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  goal          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('active','paused','done','cancelled','exhausted')),
  max_plans     INTEGER NOT NULL,
  plan_count    INTEGER NOT NULL DEFAULT 0,
  started_at    INTEGER NOT NULL,
  deadline_at   INTEGER,
  last_plan_id  TEXT REFERENCES plans(id) ON DELETE SET NULL,
  stop_reason   TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX ix_campaigns_status ON campaigns(status);
ALTER TABLE plans ADD COLUMN campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL;
CREATE INDEX ix_plans_campaign ON plans(campaign_id);
ALTER TABLE planning_requests ADD COLUMN campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL;
CREATE INDEX ix_planning_requests_campaign ON planning_requests(campaign_id);
`,
  },
  {
    version: 12,
    name: "search_index",
    sql: `
CREATE TABLE search_index (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_search_index_entity ON search_index(kind, entity_id);
CREATE VIRTUAL TABLE search_fts USING fts5(text, content='search_index', content_rowid='id');
CREATE TRIGGER search_index_ai AFTER INSERT ON search_index BEGIN
  INSERT INTO search_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER search_index_ad AFTER DELETE ON search_index BEGIN
  INSERT INTO search_fts(search_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER search_index_au AFTER UPDATE ON search_index BEGIN
  INSERT INTO search_fts(search_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO search_fts(rowid, text) VALUES (new.id, new.text);
END;
`,
  },
  {
    version: 13,
    name: "memories",
    sql: `
CREATE TABLE memories (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  plan_id      TEXT REFERENCES plans(id) ON DELETE SET NULL,
  kind         TEXT NOT NULL,
  text         TEXT NOT NULL,
  tags_json    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX ix_memories_workspace ON memories(workspace_id);
CREATE VIRTUAL TABLE memories_fts USING fts5(text, content='memories', content_rowid='rowid');
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;
CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  INSERT INTO memories_fts(rowid, text) VALUES (new.rowid, new.text);
END;
`,
  },
  {
    version: 14,
    name: "delegation",
    sql: `
ALTER TABLE plans ADD COLUMN parent_plan_id TEXT REFERENCES plans(id) ON DELETE CASCADE;
ALTER TABLE plans ADD COLUMN parent_step_id TEXT REFERENCES steps(id) ON DELETE CASCADE;
CREATE INDEX ix_plans_parent ON plans(parent_plan_id);
ALTER TABLE steps ADD COLUMN child_plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL;
ALTER TABLE steps ADD COLUMN delegate_json TEXT CHECK (delegate_json IS NULL OR json_valid(delegate_json));
CREATE INDEX ix_steps_child_plan ON steps(child_plan_id);
`,
  },
  {
    version: 15,
    name: "verifier_child",
    sql: `
ALTER TABLE steps ADD COLUMN verifier_json TEXT CHECK (verifier_json IS NULL OR json_valid(verifier_json));
ALTER TABLE steps ADD COLUMN verifier_plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL;
ALTER TABLE steps ADD COLUMN verifier_feedback TEXT;
CREATE INDEX ix_steps_verifier_plan ON steps(verifier_plan_id);
`,
  },
  {
    version: 16,
    name: "effort_tracking",
    sql: `
ALTER TABLE steps ADD COLUMN model_variant TEXT;
ALTER TABLE steps ADD COLUMN effort_noted_at INTEGER;
`,
  },
  {
    version: 17,
    name: "canary_loop",
    sql: `
ALTER TABLE sessions ADD COLUMN canary_pending_at INTEGER;
ALTER TABLE sessions ADD COLUMN canary_expected_json TEXT CHECK (canary_expected_json IS NULL OR json_valid(canary_expected_json));
`,
  },
  {
    version: 18,
    name: "event_session_scope",
    sql: `
ALTER TABLE events ADD COLUMN session_id TEXT;
CREATE INDEX ix_events_session ON events(session_id, received_at);
UPDATE events SET session_id = json_extract(payload_json, '$.sessionId')
  WHERE session_id IS NULL
    AND json_valid(payload_json)
    AND json_extract(payload_json, '$.sessionId') IS NOT NULL;
UPDATE events SET session_id = (
  SELECT s.id FROM sessions s WHERE s.runtime = events.source LIMIT 1
)
WHERE session_id IS NULL
  AND (SELECT COUNT(*) FROM sessions s WHERE s.runtime = events.source) = 1;
`,
  },
  { version: 19, name: "run_truth_columns", sql: V19_RUN_TRUTH },
  { version: 20, name: "step_truth_status", sql: V20_STEP_TRUTH_STATUS },
  { version: 21, name: "truth_events", sql: V21_TRUTH_EVENTS },
  { version: 22, name: "live_worktree", sql: V22_LIVE_WORKTREE },
  { version: 23, name: "dispatch_diagnostics", sql: V23_DISPATCH_GATES },
  { version: 24, name: "plan_branch", sql: V24_PLAN_REF },
  { version: 25, name: "strict_truth", sql: V25_STRICT_TRUTH },
];

export function openDatabase(
  path = ":memory:",
  options: { migrations?: Migration[]; synchronous?: "NORMAL" | "FULL" } = {},
): Database {
  const db = new Database(path, { create: true, strict: true });
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  if (path !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`PRAGMA synchronous = ${options.synchronous ?? "NORMAL"};`);
  }
  migrate(db, options.migrations ?? MIGRATIONS);
  return db;
}

export function migrate(db: Database, migrations: Migration[] = MIGRATIONS): void {
  // A table rebuild (SQLite cannot alter a CHECK) needs foreign keys off while
  // the old table is dropped. Verify the graph before turning them back on.
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    migrateWithForeignKeysOff(db, migrations);
    const broken = db.query("PRAGMA foreign_key_check").all();
    if (broken.length > 0) {
      throw new Error(`migrations left ${broken.length} broken foreign keys`);
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

function migrateWithForeignKeysOff(db: Database, migrations: Migration[]): void {
  const hasTable = rowOf<{ name: string }>(
    db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get(),
  );
  const applied = new Set<number>();
  if (hasTable) {
    for (const row of rowsOf<{ version: number }>(db.query("SELECT version FROM schema_migrations").all())) {
      applied.add(row.version);
    }
  }
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue;
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.query("INSERT INTO schema_migrations (version, name, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
        migration.version,
        migration.name,
        now,
        now,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

const txDepth = new WeakMap<Database, number>();

export function tx<T>(db: Database, fn: () => T): T {
  const depth = txDepth.get(db) ?? 0;
  if (depth > 0) {
    txDepth.set(db, depth + 1);
    try {
      return fn();
    } finally {
      txDepth.set(db, depth);
    }
  }
  db.exec("BEGIN IMMEDIATE");
  txDepth.set(db, 1);
  try {
    const outcome = fn();
    db.exec("COMMIT");
    return outcome;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // the transaction may already be closed by SQLite
    }
    throw error;
  } finally {
    txDepth.set(db, 0);
  }
}
