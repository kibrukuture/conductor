export const V19_RUN_TRUTH = `
ALTER TABLE runs ADD COLUMN base_commit TEXT;
ALTER TABLE runs ADD COLUMN result_commit TEXT;
ALTER TABLE runs ADD COLUMN result_tree TEXT;
ALTER TABLE runs ADD COLUMN changed_paths_json TEXT CHECK (changed_paths_json IS NULL OR json_valid(changed_paths_json));
ALTER TABLE runs ADD COLUMN evidence_hash TEXT;
ALTER TABLE runs ADD COLUMN evidence_path TEXT;
ALTER TABLE runs ADD COLUMN worktree_path TEXT;
ALTER TABLE runs ADD COLUMN no_code_change INTEGER NOT NULL DEFAULT 0 CHECK (no_code_change IN (0,1));
`;

export const V20_STEP_TRUTH_STATUS = `
CREATE TABLE steps_truth (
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
  child_plan_id  TEXT REFERENCES plans(id) ON DELETE SET NULL,
  delegate_json  TEXT CHECK (delegate_json IS NULL OR json_valid(delegate_json)),
  verifier_json  TEXT CHECK (verifier_json IS NULL OR json_valid(verifier_json)),
  verifier_plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL,
  verifier_feedback TEXT,
  model_variant  TEXT,
  effort_noted_at INTEGER
);
INSERT INTO steps_truth (
  id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json,
  status, priority, max_attempts, attempt_count, created_at, updated_at, model, escalated_at,
  runtime, child_plan_id, delegate_json, verifier_json, verifier_plan_id, verifier_feedback,
  model_variant, effort_noted_at
)
SELECT
  id, plan_id, plan_version, key, title, description, acceptance_json, depends_on_json,
  status, priority, max_attempts, attempt_count, created_at, updated_at, model, escalated_at,
  runtime, child_plan_id, delegate_json, verifier_json, verifier_plan_id, verifier_feedback,
  model_variant, effort_noted_at
FROM steps;
DROP TABLE steps;
ALTER TABLE steps_truth RENAME TO steps;
CREATE UNIQUE INDEX ux_steps_plan_version_key ON steps(plan_id, plan_version, key);
CREATE INDEX ix_steps_plan_status ON steps(plan_id, status);
CREATE INDEX ix_steps_status_priority ON steps(status, priority);
CREATE INDEX ix_steps_child_plan ON steps(child_plan_id);
CREATE INDEX ix_steps_verifier_plan ON steps(verifier_plan_id);
`;

export const V21_TRUTH_EVENTS = `
CREATE TABLE truth_events (
  id            TEXT PRIMARY KEY,
  step_id       TEXT REFERENCES steps(id) ON DELETE CASCADE,
  run_id        TEXT REFERENCES runs(id) ON DELETE CASCADE,
  event         TEXT NOT NULL,
  commit_sha    TEXT,
  tree_sha      TEXT,
  evidence_hash TEXT,
  payload_json  TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  prev_hash     TEXT,
  hash          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_truth_events_hash ON truth_events(hash);
CREATE INDEX ix_truth_events_step ON truth_events(step_id, created_at);
CREATE INDEX ix_truth_events_run ON truth_events(run_id);
`;

// One live run owns one worktree. The partial index makes the claim a database
// fact, not a convention: a second live run cannot point at the same path.
export const V22_LIVE_WORKTREE = `
CREATE UNIQUE INDEX ux_runs_live_worktree ON runs(worktree_path)
WHERE worktree_path IS NOT NULL AND status IN ('queued','running','uncertain');
`;

// Dispatch diagnostics: a busy thread records when it became busy, and a
// refused dispatch attaches its gate to the step so status and the next prompt
// can name it.
export const V23_DISPATCH_GATES = `
ALTER TABLE sessions ADD COLUMN thread_busy_since INTEGER;
ALTER TABLE steps ADD COLUMN dispatch_blocked_json TEXT CHECK (dispatch_blocked_json IS NULL OR json_valid(dispatch_blocked_json));
CREATE INDEX ix_sessions_thread_busy ON sessions(thread_busy_since) WHERE thread_busy_since IS NOT NULL;
`;

// A plan owns one branch created from master at activation. The recorded base
// commit is the only base the branch may descend from, and the branch stays
// until a plan.landed event allows the landing operation to delete it.
export const V24_PLAN_REF = `
ALTER TABLE plans ADD COLUMN branch TEXT;
ALTER TABLE plans ADD COLUMN base_commit TEXT;
CREATE INDEX ix_plans_branch ON plans(branch) WHERE branch IS NOT NULL;
`;

// Strict truth: a done step without a bound succeeded run is not proof. The
// backfill marks the old rows unverified once, and stale_reason says why.
export const V25_STRICT_TRUTH = `
ALTER TABLE steps ADD COLUMN stale_reason TEXT;
UPDATE steps SET status = 'unverified', stale_reason = 'unbound'
WHERE status = 'done'
  AND NOT EXISTS (
    SELECT 1 FROM runs r
    WHERE r.step_id = steps.id
      AND r.status = 'succeeded'
      AND (r.no_code_change = 1 OR r.result_commit IS NOT NULL)
  );
`;
