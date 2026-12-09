import type { Migration } from "#src/shared/migrations-format.ts";
import { V31_STEWARD_STATE } from "#src/shared/steward-migrations.ts";
import {
  V19_RUN_TRUTH,
  V20_STEP_TRUTH_STATUS,
  V21_TRUTH_EVENTS,
  V22_LIVE_WORKTREE,
  V23_DISPATCH_GATES,
  V24_PLAN_REF,
  V25_STRICT_TRUTH,
} from "#src/shared/truth-migrations.ts";

export const LATE_MIGRATIONS: Migration[] = [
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
  {
    version: 26,
    name: "campaign_thread_lock",
    sql: `
CREATE UNIQUE INDEX ux_campaigns_active_session ON campaigns(session_id) WHERE status = 'active';
`,
  },
  {
    version: 27,
    name: "plan_finish_phase",
    sql: `
ALTER TABLE plans ADD COLUMN finish_status TEXT NOT NULL DEFAULT 'none'
  CHECK (finish_status IN ('none','pending','waiting','merged','failed'));
ALTER TABLE plans ADD COLUMN finish_error_json TEXT
  CHECK (finish_error_json IS NULL OR json_valid(finish_error_json));
`,
  },
  {
    version: 29,
    name: "plan_finish_record",
    sql: `
CREATE TABLE plan_finish (
  plan_id                   TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  finish_status             TEXT NOT NULL DEFAULT 'none'
    CHECK (finish_status IN ('none','pending','waiting','merged','failed')),
  finish_error_json         TEXT CHECK (finish_error_json IS NULL OR json_valid(finish_error_json)),
  finish_started_at         INTEGER,
  finish_waiting_reason     TEXT,
  finish_next_retry_at      INTEGER,
  finish_pr_json            TEXT CHECK (finish_pr_json IS NULL OR json_valid(finish_pr_json)),
  finish_gate_json          TEXT CHECK (finish_gate_json IS NULL OR json_valid(finish_gate_json)),
  finish_merge_commit       TEXT,
  finish_merged_at          INTEGER,
  finish_branch_deleted_at  INTEGER,
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL
);
CREATE INDEX ix_plan_finish_status ON plan_finish(finish_status);

INSERT INTO plan_finish (
  plan_id, finish_status, finish_error_json, finish_merge_commit, finish_merged_at,
  finish_pr_json, created_at, updated_at
)
SELECT
  p.id,
  CASE
    WHEN p.finish_status = 'merged'
      OR EXISTS (SELECT 1 FROM truth_events e
                 WHERE e.event = 'plan.merged' AND json_extract(e.payload_json, '$.planId') = p.id)
      THEN 'merged'
    WHEN p.finish_status IN ('pending','waiting','failed') THEN p.finish_status
    ELSE 'none'
  END,
  CASE
    WHEN p.finish_status = 'merged'
      OR EXISTS (SELECT 1 FROM truth_events e
                 WHERE e.event = 'plan.merged' AND json_extract(e.payload_json, '$.planId') = p.id)
      THEN NULL
    ELSE p.finish_error_json
  END,
  (SELECT json_extract(e.payload_json, '$.mergeCommit') FROM truth_events e
   WHERE e.event = 'plan.merged' AND json_extract(e.payload_json, '$.planId') = p.id
   ORDER BY e.created_at DESC LIMIT 1),
  (SELECT e.created_at FROM truth_events e
   WHERE e.event = 'plan.merged' AND json_extract(e.payload_json, '$.planId') = p.id
   ORDER BY e.created_at DESC LIMIT 1),
  (SELECT json_object(
      'number', json_extract(e.payload_json, '$.pr'),
      'url', json_extract(e.payload_json, '$.url'),
      'headSha', json_extract(e.payload_json, '$.head'),
      'state', 'merged')
   FROM truth_events e
   WHERE e.event = 'plan.merged' AND json_extract(e.payload_json, '$.planId') = p.id
   ORDER BY e.created_at DESC LIMIT 1),
  p.created_at,
  p.updated_at
FROM plans p;

UPDATE plan_finish
SET finish_branch_deleted_at = finish_merged_at
WHERE finish_status = 'merged' AND finish_merged_at IS NOT NULL;
`,
  },
  {
    version: 30,
    name: "runs_attempt_index",
    sql: `
DROP INDEX IF EXISTS ux_runs_step_attempt;
CREATE UNIQUE INDEX ux_runs_step_attempt ON runs(step_id, attempt);
DROP INDEX IF EXISTS ix_runs_step_attempt;
`,
  },
  {
    version: 31,
    name: "steward_state",
    sql: V31_STEWARD_STATE,
  },
  {
    version: 32,
    name: "plan_graph",
    sql: `
ALTER TABLE campaigns ADD COLUMN mode TEXT NOT NULL DEFAULT 'serial' CHECK (mode IN ('serial','graph'));
ALTER TABLE plans ADD COLUMN cohort TEXT;
ALTER TABLE plans ADD COLUMN graph_priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plans ADD COLUMN isolation TEXT NOT NULL DEFAULT 'own-worktree' CHECK (isolation IN ('own-worktree'));

CREATE TABLE plan_edges (
  campaign_id  TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  from_plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  to_plan_id   TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('depends_on','same_surface','supersedes')),
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (from_plan_id, to_plan_id, kind),
  CHECK (from_plan_id != to_plan_id)
);
CREATE INDEX ix_plan_edges_campaign ON plan_edges(campaign_id);
CREATE INDEX ix_plan_edges_to ON plan_edges(to_plan_id);

CREATE TABLE plan_claims (
  id          TEXT PRIMARY KEY,
  plan_id     TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  surface     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('path','migration','capability','test-helper')),
  created_at  INTEGER NOT NULL,
  released_at INTEGER,
  UNIQUE (plan_id, surface, kind)
);
CREATE UNIQUE INDEX ux_plan_claims_active ON plan_claims(surface) WHERE released_at IS NULL;
CREATE INDEX ix_plan_claims_plan ON plan_claims(plan_id);
CREATE INDEX ix_plan_claims_campaign ON plan_claims(campaign_id);
`,
  },
  {
    version: 33,
    name: "seats",
    sql: `
CREATE TABLE seats (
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
  released_at        INTEGER
);
CREATE UNIQUE INDEX ux_seats_active_plan ON seats(plan_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX ux_seats_active_worktree ON seats(worktree_path)
  WHERE released_at IS NULL AND worktree_path IS NOT NULL;
CREATE INDEX ix_seats_status ON seats(status);
CREATE INDEX ix_seats_session ON seats(session_id);
CREATE INDEX ix_seats_lease ON seats(lease_id);
`,
  },
  {
    version: 34,
    name: "facts",
    sql: `
CREATE TABLE facts (
  id            TEXT PRIMARY KEY,
  author        TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('node','cohort','tree','global')),
  subject       TEXT NOT NULL,
  claim         TEXT NOT NULL,
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  confidence    REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
  version       INTEGER NOT NULL CHECK (version > 0),
  supersedes    TEXT REFERENCES facts(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (author, subject, version)
);
CREATE INDEX ix_facts_scope_subject ON facts(scope, subject);
CREATE INDEX ix_facts_supersedes ON facts(supersedes);
`,
  },
];
