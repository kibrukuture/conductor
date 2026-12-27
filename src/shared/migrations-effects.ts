import type { Migration } from "#src/shared/migrations-format.ts";

/**
 * The effect, repair, launch, daemon and program tables, plus the additive
 * columns the recovery and live-acceptance plans read. Append-only.
 */
export const EFFECT_MIGRATIONS: Migration[] = [
  {
    version: 38,
    name: "effect_leases",
    sql: `
CREATE TABLE effect_leases (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('final-gate','finish','launch','admission','outbox','merge-review')),
  entity_id    TEXT NOT NULL,
  owner        TEXT NOT NULL,
  token        INTEGER NOT NULL,
  acquired_at  INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  released_at  INTEGER,
  status       TEXT NOT NULL CHECK (status IN ('active','done','failed','cancelled')),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_effect_leases_active ON effect_leases(kind, entity_id) WHERE released_at IS NULL;
CREATE INDEX ix_effect_leases_status ON effect_leases(status);
`,
  },
  {
    version: 39,
    name: "repairs",
    sql: `
CREATE TABLE repairs (
  id            TEXT PRIMARY KEY,
  entity_type   TEXT NOT NULL CHECK (entity_type IN ('plan','step','run','finish','seat','campaign','daemon')),
  entity_id     TEXT NOT NULL,
  action        TEXT NOT NULL,
  from_status   TEXT NOT NULL,
  to_status     TEXT NOT NULL,
  actor         TEXT NOT NULL,
  reason        TEXT NOT NULL CHECK (length(reason) > 0),
  attempt       INTEGER NOT NULL,
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (entity_type, entity_id, action, from_status, to_status, attempt)
);
CREATE INDEX ix_repairs_entity ON repairs(entity_type, entity_id);
`,
  },
  {
    version: 40,
    name: "session_launches",
    sql: `
CREATE TABLE session_launches (
  id                TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  parent_plan_id    TEXT REFERENCES plans(id) ON DELETE SET NULL,
  parent_step_id    TEXT REFERENCES steps(id) ON DELETE SET NULL,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role              TEXT NOT NULL,
  runtime           TEXT NOT NULL,
  project_id        TEXT,
  thread_id         TEXT,
  directory         TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  launch_key        TEXT NOT NULL UNIQUE,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX ix_session_launches_session ON session_launches(session_id);
CREATE INDEX ix_session_launches_parent ON session_launches(parent_session_id);
CREATE INDEX ix_session_launches_plan ON session_launches(parent_plan_id);
CREATE INDEX ix_session_launches_step ON session_launches(parent_step_id);
CREATE INDEX ix_session_launches_workspace ON session_launches(workspace_id);
`,
  },
  {
    version: 41,
    name: "daemon_instances",
    sql: `
CREATE TABLE daemon_instances (
  id            TEXT PRIMARY KEY,
  pid           INTEGER NOT NULL,
  started_at    INTEGER NOT NULL,
  loaded_commit TEXT NOT NULL,
  heartbeat_at  INTEGER NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('starting','ready','draining','stopped')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX ix_daemon_instances_status ON daemon_instances(status);
`,
  },
  {
    version: 42,
    name: "program_manifests",
    sql: `
CREATE TABLE program_manifests (
  id            TEXT PRIMARY KEY,
  program       TEXT NOT NULL,
  version       INTEGER NOT NULL,
  hash          TEXT NOT NULL UNIQUE,
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (program, version)
);
CREATE INDEX ix_program_manifests_program ON program_manifests(program);
`,
  },
  {
    version: 43,
    name: "effect_columns",
    sql: `
ALTER TABLE runs ADD COLUMN untracked_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(untracked_paths_json));
ALTER TABLE runs ADD COLUMN base_kind TEXT CHECK (base_kind IN ('branch_merge_base','plan_base','workspace_head'));
ALTER TABLE runs ADD COLUMN failure_kind TEXT;

ALTER TABLE plans ADD COLUMN outcome_json TEXT CHECK (outcome_json IS NULL OR json_valid(outcome_json));
ALTER TABLE plans ADD COLUMN program_key TEXT;
ALTER TABLE plans ADD COLUMN final_check_kind TEXT;
ALTER TABLE plans ADD COLUMN final_check_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plans ADD COLUMN final_check_next_retry_at INTEGER;
ALTER TABLE plans ADD COLUMN final_check_head TEXT;
ALTER TABLE plans ADD COLUMN final_check_output_hash TEXT;

ALTER TABLE plan_finish ADD COLUMN failure_kind TEXT;
ALTER TABLE plan_finish ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plan_finish ADD COLUMN next_retry_at INTEGER;
ALTER TABLE plan_finish ADD COLUMN last_head TEXT;

ALTER TABLE sessions ADD COLUMN model_base TEXT;
ALTER TABLE sessions ADD COLUMN model_variant TEXT;

ALTER TABLE seats ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
ALTER TABLE seats ADD COLUMN role TEXT;
ALTER TABLE seats ADD COLUMN directory TEXT;
CREATE INDEX ix_seats_parent_session ON seats(parent_session_id);
`,
  },
  {
    version: 44,
    name: "outbox_terminal_states",
    sql: `
CREATE TABLE outbox_next (
  id                 TEXT PRIMARY KEY,
  topic              TEXT NOT NULL,
  payload_json       TEXT NOT NULL CHECK (json_valid(payload_json)),
  status             TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','done','failed','cancelled','dead_letter')),
  attempts           INTEGER NOT NULL DEFAULT 0,
  available_at       INTEGER NOT NULL,
  locked_until       INTEGER,
  last_error         TEXT,
  dedupe_key         TEXT,
  next_retry_at      INTEGER,
  dead_letter_reason TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
INSERT INTO outbox_next (id, topic, payload_json, status, attempts, available_at, locked_until, last_error, dedupe_key, created_at, updated_at)
  SELECT id, topic, payload_json, status, attempts, available_at, locked_until, last_error, dedupe_key, created_at, updated_at FROM outbox;
DROP TABLE outbox;
ALTER TABLE outbox_next RENAME TO outbox;
CREATE UNIQUE INDEX ux_outbox_dedupe_key ON outbox(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX ix_outbox_status_available ON outbox(status, available_at);
`,
  },
  {
    version: 45,
    name: "effect_idempotency",
    sql: `
ALTER TABLE effect_leases ADD COLUMN idempotency_key TEXT;
ALTER TABLE effect_leases ADD COLUMN outcome_json TEXT CHECK (outcome_json IS NULL OR json_valid(outcome_json));
CREATE UNIQUE INDEX ux_effect_leases_key ON effect_leases(idempotency_key) WHERE idempotency_key IS NOT NULL;
`,
  },
  {
    version: 46,
    name: "outbox_cancelled_repair",
    sql: `
UPDATE outbox
SET status = 'cancelled', next_retry_at = NULL, dead_letter_reason = NULL,
    updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE status = 'failed' AND last_error = 'run is cancelled';
`,
  },
  {
    version: 47,
    name: "campaign_program",
    sql: `
ALTER TABLE campaigns ADD COLUMN program TEXT;
CREATE UNIQUE INDEX ux_campaigns_workspace_program ON campaigns(workspace_id, program)
  WHERE program IS NOT NULL;
`,
  },
  {
    version: 48,
    name: "planning_retry",
    sql: `
ALTER TABLE planning_requests ADD COLUMN retry_request_id TEXT;
CREATE INDEX ix_planning_requests_retry ON planning_requests(retry_request_id);
`,
  },
  {
    version: 49,
    name: "step_transient_verify",
    sql: `
ALTER TABLE steps ADD COLUMN verify_next_at INTEGER;
ALTER TABLE steps ADD COLUMN transient_started_at INTEGER;
CREATE INDEX ix_steps_verify_next ON steps(status, verify_next_at);
`,
  },
  {
    version: 50,
    name: "step_verdicts",
    sql: `
CREATE TABLE step_verdicts (
  id            TEXT PRIMARY KEY,
  step_id       TEXT NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  result_commit TEXT NOT NULL,
  evidence_hash TEXT NOT NULL,
  passed        INTEGER NOT NULL CHECK (passed IN (0,1)),
  summary       TEXT,
  output        TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (step_id, run_id, result_commit, evidence_hash)
);
`,
  },
  {
    version: 52,
    name: "single_conductor_cleanup",
    sql: `
CREATE TABLE plans_new (
  id           TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL DEFAULT 1,
  title        TEXT NOT NULL,
  goal         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('draft','awaiting_approval','active','paused','blocked','done','cancelled')),
  budget_id    TEXT REFERENCES budgets(id) ON DELETE SET NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  completed_at INTEGER,
  final_check_json TEXT CHECK (final_check_json IS NULL OR json_valid(final_check_json)),
  final_check_status TEXT NOT NULL DEFAULT 'none'
    CHECK (final_check_status IN ('none','pending','passed','failed')),
  branch TEXT,
  base_commit TEXT,
  finish_status TEXT NOT NULL DEFAULT 'none'
    CHECK (finish_status IN ('none','pending','waiting','merged','failed')),
  finish_error_json TEXT CHECK (finish_error_json IS NULL OR json_valid(finish_error_json)),
  isolation TEXT NOT NULL DEFAULT 'own-worktree' CHECK (isolation IN ('own-worktree')),
  outcome_json TEXT CHECK (outcome_json IS NULL OR json_valid(outcome_json)),
  final_check_kind TEXT,
  final_check_attempts INTEGER NOT NULL DEFAULT 0,
  final_check_next_retry_at INTEGER,
  final_check_head TEXT,
  final_check_output_hash TEXT
);
INSERT INTO plans_new (
  id, session_id, version, title, goal, status, budget_id, created_at, updated_at, completed_at,
  final_check_json, final_check_status, branch, base_commit, finish_status, finish_error_json,
  isolation, outcome_json, final_check_kind, final_check_attempts, final_check_next_retry_at,
  final_check_head, final_check_output_hash
)
SELECT
  id, session_id, version, title, goal, status, budget_id, created_at, updated_at, completed_at,
  final_check_json, final_check_status, branch, base_commit, finish_status, finish_error_json,
  isolation, outcome_json, final_check_kind, final_check_attempts, final_check_next_retry_at,
  final_check_head, final_check_output_hash
FROM plans;
DROP TABLE plans;
ALTER TABLE plans_new RENAME TO plans;
CREATE INDEX ix_plans_session ON plans(session_id);
CREATE INDEX ix_plans_status ON plans(status);
CREATE INDEX ix_plans_branch ON plans(branch) WHERE branch IS NOT NULL;

CREATE TABLE steps_new (
  id             TEXT PRIMARY KEY,
  plan_id        TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  plan_version   INTEGER NOT NULL,
  key            TEXT NOT NULL,
  title          TEXT NOT NULL,
  description    TEXT NOT NULL,
  acceptance_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(acceptance_json)),
  depends_on_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on_json)),
  status         TEXT NOT NULL CHECK (status IN ('pending','ready','running','verifying','done','repairing','blocked','cancelled','stale','unverified')),
  priority       INTEGER NOT NULL DEFAULT 0,
  max_attempts   INTEGER NOT NULL DEFAULT 3,
  attempt_count  INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  model          TEXT,
  escalated_at   INTEGER,
  runtime        TEXT,
  model_variant  TEXT,
  effort_noted_at INTEGER,
  dispatch_blocked_json TEXT CHECK (dispatch_blocked_json IS NULL OR json_valid(dispatch_blocked_json)),
  stale_reason TEXT,
  verify_next_at INTEGER,
  transient_started_at INTEGER
);
INSERT INTO steps_new (
  id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status,
  priority, max_attempts, attempt_count, created_at, updated_at, model, escalated_at, runtime,
  model_variant, effort_noted_at, dispatch_blocked_json, stale_reason, verify_next_at, transient_started_at
)
SELECT
  id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json, status,
  priority, max_attempts, attempt_count, created_at, updated_at, model, escalated_at, runtime,
  model_variant, effort_noted_at, dispatch_blocked_json, stale_reason, verify_next_at, transient_started_at
FROM steps;
DROP TABLE steps;
ALTER TABLE steps_new RENAME TO steps;
CREATE UNIQUE INDEX ux_steps_plan_version_key ON steps(plan_id, plan_version, key);
CREATE INDEX ix_steps_plan_status ON steps(plan_id, status);
CREATE INDEX ix_steps_status_priority ON steps(status, priority);
CREATE INDEX ix_steps_verify_next ON steps(status, verify_next_at);

CREATE TABLE planning_requests_new (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  task_id    TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  goal       TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('pending','draft_created','failed','cancelled')),
  plan_id    TEXT REFERENCES plans(id) ON DELETE SET NULL,
  run_id     TEXT,
  error      TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retry_request_id TEXT
);
INSERT INTO planning_requests_new (
  id, session_id, task_id, goal, status, plan_id, run_id, error, created_at, updated_at, retry_request_id
)
SELECT id, session_id, task_id, goal, status, plan_id, run_id, error, created_at, updated_at, retry_request_id
FROM planning_requests;
DROP TABLE planning_requests;
ALTER TABLE planning_requests_new RENAME TO planning_requests;
CREATE INDEX ix_planning_requests_status ON planning_requests(status);
CREATE INDEX ix_planning_requests_session ON planning_requests(session_id);
CREATE UNIQUE INDEX ux_planning_requests_task ON planning_requests(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX ix_planning_requests_retry ON planning_requests(retry_request_id);

ALTER TABLE steward_decisions DROP COLUMN campaign_id;

DROP TABLE IF EXISTS plan_admissions;
DROP TABLE IF EXISTS plan_claims;
DROP TABLE IF EXISTS plan_edges;
DROP TABLE IF EXISTS seats;
DROP TABLE IF EXISTS session_launches;
DROP TABLE IF EXISTS campaigns;
DROP TABLE IF EXISTS program_manifests;
`,
  },
  {
    version: 53,
    name: "retire_program_manifests",
    sql: `
DROP TABLE IF EXISTS program_manifests;
`,
  },
  {
    version: 54,
    name: "status_v2",
    sql: `
ALTER TABLE plans ADD COLUMN priority INTEGER NOT NULL DEFAULT 100;
ALTER TABLE plans ADD COLUMN priority_reason TEXT;
CREATE INDEX ix_plans_priority ON plans(priority, created_at);

CREATE TABLE plan_stage_events (
  id          TEXT PRIMARY KEY,
  plan_id     TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  step_id     TEXT REFERENCES steps(id) ON DELETE CASCADE,
  run_id      TEXT REFERENCES runs(id) ON DELETE CASCADE,
  stage       TEXT NOT NULL CHECK (stage IN (
                'final_check','pr','gate','merge','branch_delete','done'
              )),
  status      TEXT NOT NULL CHECK (status IN ('running','passed','failed','waiting','skipped')),
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  duration_ms INTEGER,
  attempt     INTEGER NOT NULL DEFAULT 0,
  reason      TEXT,
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  dedupe_key  TEXT UNIQUE,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX ix_plan_stage_events_plan ON plan_stage_events(plan_id, started_at);
CREATE INDEX ix_plan_stage_events_step ON plan_stage_events(step_id, started_at);
CREATE INDEX ix_plan_stage_events_run ON plan_stage_events(run_id, started_at);

CREATE TABLE run_file_changes (
  run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  path        TEXT NOT NULL,
  old_path    TEXT,
  change_kind TEXT NOT NULL CHECK (change_kind IN ('added','modified','deleted','renamed')),
  additions   INTEGER,
  deletions   INTEGER,
  is_binary   INTEGER NOT NULL DEFAULT 0 CHECK (is_binary IN (0,1)),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (run_id, path)
);
CREATE INDEX ix_run_file_changes_run ON run_file_changes(run_id);
`,
  },
  {
    version: 55,
    name: "step_reviews",
    sql: `
ALTER TABLE planning_requests ADD COLUMN step_id TEXT REFERENCES steps(id) ON DELETE SET NULL;
CREATE INDEX ix_planning_requests_step ON planning_requests(step_id, created_at);
`,
  },
  {
    version: 56,
    name: "chat",
    sql: `
CREATE TABLE chat_messages (
  id         TEXT PRIMARY KEY,
  author     TEXT NOT NULL CHECK (author IN ('owner','conductor')),
  body       TEXT NOT NULL,
  task_id    TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX ix_chat_messages_created ON chat_messages(created_at);

CREATE TABLE task_files (
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  name       TEXT NOT NULL,
  path       TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, position)
);
`,
  },
  {
    // Where each chain of proofs ends. A deleted step takes its end with it.
    version: 57,
    name: "truth_heads",
    sql: `
CREATE TABLE truth_heads (
  chain_id    TEXT PRIMARY KEY,
  hash        TEXT NOT NULL,
  event_count INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
INSERT INTO truth_heads (chain_id, hash, event_count, updated_at)
SELECT COALESCE(e.step_id, 'workspace'), e.hash,
       (SELECT COUNT(*) FROM truth_events n WHERE n.step_id IS e.step_id), e.created_at
FROM truth_events e
WHERE e.rowid = (
  SELECT l.rowid FROM truth_events l WHERE l.step_id IS e.step_id ORDER BY l.created_at DESC, l.rowid DESC LIMIT 1
);
CREATE TRIGGER truth_heads_follow_steps AFTER DELETE ON steps
BEGIN DELETE FROM truth_heads WHERE chain_id = OLD.id; END;
`,
  },
];
