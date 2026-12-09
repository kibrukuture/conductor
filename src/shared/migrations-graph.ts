import type { Migration } from "#src/shared/migrations-format.ts";

export const GRAPH_MIGRATIONS: Migration[] = [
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
  {
    version: 35,
    name: "plan_contract_key",
    sql: `
ALTER TABLE plans ADD COLUMN contract_key TEXT;
CREATE UNIQUE INDEX ux_plans_campaign_contract ON plans(campaign_id, contract_key)
  WHERE contract_key IS NOT NULL;
`,
  },
  {
    version: 36,
    name: "plan_surfaces",
    sql: `
ALTER TABLE plans ADD COLUMN surfaces_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(surfaces_json));
`,
  },
  {
    version: 37,
    name: "plan_admissions",
    sql: `
CREATE TABLE plan_admissions (
  plan_id     TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  wave_id     TEXT NOT NULL,
  admitted_at INTEGER NOT NULL,
  PRIMARY KEY (plan_id, wave_id)
);
CREATE INDEX ix_plan_admissions_wave ON plan_admissions(wave_id);
`,
  },
];
