/** The Steward control-plane tables. Kept beside the truth migrations. */
export const V31_STEWARD_STATE = `
CREATE TABLE steward_state (
  workspace_id          TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  lease_owner           TEXT,
  lease_expires_at      INTEGER,
  fencing_token         INTEGER NOT NULL DEFAULT 0,
  paused                INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0,1)),
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  last_decision_at      INTEGER,
  last_plan_id          TEXT REFERENCES plans(id) ON DELETE SET NULL,
  last_progress_at      INTEGER,
  last_progress_plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL,
  updated_at            INTEGER NOT NULL
);
CREATE INDEX ix_steward_state_lease ON steward_state(lease_owner, lease_expires_at);

CREATE TABLE steward_decisions (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id       TEXT,
  observed_plan_id  TEXT,
  observed_status   TEXT,
  observed_finish   TEXT,
  chosen_plan_id    TEXT,
  action            TEXT NOT NULL CHECK (action IN (
                      'handoff','waiting','landed','abandoned','finish_gap',
                      'pool_empty','multiple_active','waiting_for_capacity',
                      'awaiting_approval','refused','circuit_open','paused','stalled'
                    )),
  reason            TEXT,
  fencing_token     INTEGER NOT NULL,
  idempotency_key   TEXT NOT NULL UNIQUE,
  created_at        INTEGER NOT NULL
);
CREATE INDEX ix_steward_decisions_workspace ON steward_decisions(workspace_id, created_at);

CREATE TABLE steward_deferrals (
  plan_id      TEXT PRIMARY KEY REFERENCES plans(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  deferred_by  TEXT NOT NULL,
  reason       TEXT NOT NULL,
  deferred_at  INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX ix_steward_deferrals_workspace ON steward_deferrals(workspace_id, deferred_at);
`;
