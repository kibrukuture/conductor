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
    version: 51,
    name: "seat_liveness_invariant",
    sql: `
CREATE TABLE seats_rebuild (
  id                 TEXT PRIMARY KEY,
  plan_id            TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  session_id         TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  cohort             TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('reserved','launching','active','waiting','released','quarantined')),
  branch             TEXT,
  base_commit        TEXT,
  worktree_path      TEXT,
  lease_id           TEXT REFERENCES leases(id) ON DELETE SET NULL,
  runtime            TEXT NOT NULL,
  runtime_session_id TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  released_at        INTEGER,
  parent_session_id  TEXT,
  role               TEXT,
  directory          TEXT,
  CHECK ((status = 'released') = (released_at IS NOT NULL))
);
INSERT INTO seats_rebuild (
  id, plan_id, session_id, cohort, status, branch, base_commit, worktree_path, lease_id,
  runtime, runtime_session_id, created_at, updated_at, released_at, parent_session_id, role, directory
)
SELECT id, plan_id, session_id, cohort,
  CASE WHEN released_at IS NOT NULL AND status <> 'released' THEN 'released' ELSE status END,
  branch, base_commit, worktree_path, lease_id, runtime, runtime_session_id, created_at, updated_at,
  CASE WHEN status = 'released' THEN COALESCE(released_at, updated_at) ELSE NULL END,
  parent_session_id, role, directory
FROM seats;
DROP TABLE seats;
ALTER TABLE seats_rebuild RENAME TO seats;
CREATE UNIQUE INDEX ux_seats_active_plan ON seats(plan_id)
  WHERE released_at IS NULL AND status NOT IN ('released','quarantined');
CREATE UNIQUE INDEX ux_seats_active_worktree ON seats(worktree_path)
  WHERE released_at IS NULL AND worktree_path IS NOT NULL AND status NOT IN ('released','quarantined');
CREATE INDEX ix_seats_status ON seats(status);
CREATE INDEX ix_seats_session ON seats(session_id);
CREATE INDEX ix_seats_lease ON seats(lease_id);
`,
  },
];
