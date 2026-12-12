# Conductor Design

Status: Phase 0 (design only, no product code)
Version: 1
Date: 2026-12-05

Conductor is a generalized orchestration service that sits beside a coding agent
runtime. It owns long-running plans, drives them step by step, reacts to external
events, and stops when the plan is done. It works across many sessions and
workspaces, not one chat.

Primary runtime: OpenCode V2. Secondary runtime: T3 Code server over its MCP
endpoint. Neither runtime is hardwired into the core.

This document is the Phase 0 deliverable. Milestone M0 ends here.

---

## 1. Sources studied

Every claim below about a runtime API comes from one of these pages, fetched on
2026-12-05. Where a page does not state something, the gap is recorded as an
assumption or as unverified.

| Source                                                                   | What it informed                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [opencode.ai/docs](https://opencode.ai/docs/)                            | OpenCode V2 install surfaces (CLI, desktop, web), and the entry points for config, plugins and MCP.                                                                                                                                                                  |
| [opencode.ai/docs/api](https://opencode.ai/docs/api)                     | The HTTP surface: `GET /api/event`, `POST /api/session/{sessionID}/prompt`, `POST /api/session/{sessionID}/permission/{requestID}/reply`, session forms, session interrupt, worktrees, VCS, config. 205 operations over OpenAPI 3.1.0.                               |
| [opencode.ai/docs/build/plugins](https://opencode.ai/docs/build/plugins) | Plugin packaging (`@opencode/plugin`), server/TUI/GUI/RPC parts, loading from `.opencode/plugins` or `opencode.json(c)`. Conductor can ship an optional OpenCode plugin later, but the core uses HTTP.                                                               |
| [opencode.ai/docs/build/sdk](https://opencode.ai/docs/build/sdk)         | `@opencode/sdk` embeds OpenCode in-process (`OpenCode.create()`), with `opencode.sessions.prompt()` and `opencode.events.subscribe()`; `@opencode/client` is the network client. Conductor uses the network client by default so it can sit beside a running server. |
| [opencode.ai/docs/config](https://opencode.ai/docs/config)               | `opencode.json(c)` precedence, `mcp.servers`, permissions, policies, agents, commands.                                                                                                                                                                               |
| [opencode.ai/docs/mcp-servers](https://opencode.ai/docs/mcp-servers)     | MCP server configuration, Code Mode, timeouts, and the `_meta["ai.opencode/sessionID"]` correlation value passed to MCP tools. Conductor's MCP server can use that value to correlate calls to sessions, but never as authentication.                                |
| [t3.codes/docs](https://t3.codes/docs)                                   | T3 Code host/client model, projects, threads, worktrees, permission modes. A T3 thread is the session analogue.                                                                                                                                                      |
| [t3.codes/docs/remote-access](https://t3.codes/docs/remote-access)       | T3 Connect, pairing, scoped tokens, MCP URL, linked environments. Relevant to how Conductor authenticates to a T3 server.                                                                                                                                            |
| [t3.codes/docs/outside-agents](https://t3.codes/docs/outside-agents)     | The T3 MCP endpoint (`https://<environment-address>/mcp`), documented tools `t3_thread_launch`, `t3_thread_wait`, `t3_thread_read`, `t3_thread_list`, MCP events (`io.modelcontextprotocol/events`), and host scripting via `t3 thread`.                             |
| [t3.codes/docs/workflows](https://t3.codes/docs/workflows)               | T3's own durable workflow engine: checkpoints, `--key` idempotency, approvals, triggers, concurrency pools. Conductor uses T3 as a runtime, not as its orchestrator, and deliberately does not depend on T3 Workflows.                                               |

### 1.1 What the sources do not state

The API overview lists routes and schemas, not the event type strings emitted by
`GET /api/event`. The T3 outside-agents page names event categories (turn,
approval, guest, PR watch, workflow) but not the exact JSON shapes. Conductor
therefore defines a normalized event vocabulary and treats runtime event names as
an adapter mapping that is pinned against the live event schema in M2. Unknown
runtime events are stored raw and ignored with a counter, never guessed at.

---

## 2. Repository inspection

The workspace at `/Users/kibrukuture/.t3/scratch/2026-12-05-the-core-of-the-generalized-77f4f51d`
is empty: no source files, no `package.json`, no lockfile, no test configuration,
no lint or formatting configuration, no git remote.

Therefore there is no existing language, package manager, test runner, lint or
format rule to inherit. The toolchain available on this machine is:

| Tool    | Available | Version |
| ------- | --------- | ------- |
| bun     | yes       | 1.3.14  |
| node    | yes       | 26.14.0 |
| npm     | yes       | present |
| sqlite3 | yes       | 3.51.0  |
| git     | yes       | present |

Conductor defines its own conventions, recorded as assumptions A1 and A2:

- Language: TypeScript, strict mode.
- Runtime and package manager: Bun.
- Database driver: `bun:sqlite` (built in).
- Test runner: `bun:test` (built in).
- Lint and format: Biome, one tool for both.
- HTTP server: `Bun.serve` (built in).
- No web framework, no ORM, no queue library.

These are proposals for M1 and are not yet enforced, because Phase 0 produces no
code. Each milestone ends with typecheck, lint and tests, per the rules of
engagement.

---

## 3. Goals, non-goals, and invariants

### 3.1 Goals

1. Own a plan as a versioned DAG of steps and drive it to a terminal state.
2. Work across many sessions and workspaces concurrently.
3. Attach only when a request is plan-based, and never silently.
4. Survive `kill -9` and restart without duplicating work.
5. React to external events (Linear, Sentry, Slack, Notion, GitHub).
6. Expose the same operations to agents (MCP) and humans (CLI, HTTP).
7. Verify acceptance criteria before calling a step done.

### 3.2 Non-goals

- Being an agent runtime. Conductor drives runtimes; it does not implement one.
- Being a T3 Workflows replacement. T3 Workflows is not used.
- Multi-tenant SaaS. This is a local-first service bound to 127.0.0.1.
- Model-based planning in Phase 0. The classifier is rule-based.

### 3.3 Invariants

These are enforced in code and tested as properties.

- I1: A session has at most one unreleased lease.
- I2: Only the lease owner may drive a session.
- I3: A run that was `running` at process death becomes `uncertain`, never
  `succeeded`.
- I4: A step becomes `ready` only when every dependency is `done`.
- I5: A plan is `done` only when no step is `pending`, `ready`, `running` or
  `repairing`, and no step is `blocked`.
- I6: Every event is processed at most once by dedupe key, and replaying it
  produces the same state.
- I7: A side effect is marked processed only after it commits.
- I8: No push to the default branch, no force push, no branch deletion.
- I9: Secrets never enter SQLite, logs or prompts.

---

## 4. Mental model

| Term    | Meaning                                                                |
| ------- | ---------------------------------------------------------------------- |
| SESSION | One conversation with an agent runtime. OpenCode session or T3 thread. |
| PLAN    | A versioned DAG of steps.                                              |
| STEP    | One unit of work with acceptance criteria.                             |
| RUN     | One attempt to execute a step in a session.                            |
| TASK    | External work discovered from an integration.                          |
| LEASE   | Ownership of a session by one Conductor instance.                      |
| EVENT   | A normalized fact from a runtime or integration.                       |

Everything that crosses a process boundary is idempotent by a stable key.

---

## 5. Component diagram

```mermaid
flowchart TB
  subgraph Clients
    CLI[conductor CLI]
    MCPC[Agent over MCP]
    HTTPC[Local HTTP client]
    SlackC[Slack approver]
    T3UI[T3 Code thread]
  end

  subgraph Daemon[conductord]
    API[HTTP API and MCP server]
    POLICY[Policy engine and classifier]
    SCHED[Scheduler]
    LEASE[Lease manager]
    EVENTS[Event loop]
    OUTBOX[Outbox worker]
    PROMPT[Prompt composer]
    VERIFY[Verification runner]
    APPROVE[Approval broker]
    BUDGET[Budget manager]
    AUDIT[Audit log and artifact store]
    DB[(SQLite WAL)]
  end

  subgraph Runtimes
    OC[OpenCode V2 adapter]
    T3[T3 Code adapter]
    GEN[Generic HTTP adapter]
  end

  subgraph Integrations
    LIN[Linear]
    SEN[Sentry]
    SLA[Slack]
    NOT[Notion]
    GH[GitHub]
  end

  WS[(Workspace git checkouts)]

  CLI --> API
  MCPC --> API
  HTTPC --> API
  SlackC --> APPROVE
  T3UI --> APPROVE

  API --> POLICY
  API --> SCHED
  API --> APPROVE
  API --> BUDGET
  API --> AUDIT

  EVENTS --> OUTBOX
  OUTBOX --> SCHED
  OUTBOX --> APPROVE
  OUTBOX --> BUDGET

  SCHED --> LEASE
  SCHED --> PROMPT
  SCHED --> BUDGET
  PROMPT --> OC
  PROMPT --> T3
  PROMPT --> GEN
  VERIFY --> WS
  SCHED --> VERIFY

  OC --> EVENTS
  T3 --> EVENTS
  GEN --> EVENTS

  LIN --> EVENTS
  SEN --> EVENTS
  SLA --> EVENTS
  NOT --> EVENTS
  GH --> EVENTS

  LEASE --> DB
  SCHED --> DB
  EVENTS --> DB
  OUTBOX --> DB
  APPROVE --> DB
  BUDGET --> DB
  AUDIT --> DB
```

Deployment shape: one `conductord` process per machine by default, with lease
rows making a second process safe rather than fast. The database is a single
SQLite file in WAL mode. The HTTP listener and MCP server bind to 127.0.0.1.

---

## 6. Runtime adapter interface

```ts
export interface RuntimeAdapter {
  readonly id: "opencode" | "t3code" | "generic-http";
  listSessions(workspace: WorkspaceRef): Promise<RuntimeSession[]>;
  getSession(id: string): Promise<RuntimeSession>;
  sendPrompt(sessionId: string, prompt: string, options: PromptOptions): Promise<RunHandle>;
  interrupt(sessionId: string): Promise<void>;
  replyPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void>;
  subscribeEvents(cursor?: string): AsyncIterable<RuntimeEvent>;
  capabilities(): RuntimeCapabilities;
}

export interface RuntimeCapabilities {
  approvals: boolean;
  questions: boolean;
  mcp: boolean;
  worktrees: boolean;
  streaming: boolean;
}
```

`RunHandle` carries `{ runtimeRunId, sessionId, idempotencyKey, startedAt }`.
`PromptOptions` carries `{ idempotencyKey, agent?, model?, timeoutMs?, metadata? }`.
`RuntimeEvent` is `{ source, sourceEventId, type, payload, receivedAt }` before
normalization.

### 6.1 OpenCode adapter (primary)

Base URL: the local OpenCode V2 server, default `http://127.0.0.1:<port>`.
Authentication: bearer token from the OpenCode credential store or environment,
never written to SQLite.

Documented routes used:

- `GET /api/session` and `GET /api/session/{sessionID}` for session discovery.
- `POST /api/session/{sessionID}/prompt` to send a prompt.
- `POST /api/session/{sessionID}/interrupt` to stop a turn.
- `POST /api/session/{sessionID}/permission/{requestID}/reply` to answer a
  permission request.
- `GET /api/session/{sessionID}/permission` to list pending permission requests.
- `GET` and `POST /api/session/{sessionID}/form` plus
  `POST /api/session/{sessionID}/form/{formID}/reply` for questions and forms.
- `GET /api/event` for the event stream.
- `GET /api/worktree`, `POST /api/worktree`, `DELETE /api/worktree` for isolated
  workspaces where the runtime supports it.
- `GET /api/vcs`, `GET /api/vcs/status`, `GET /api/vcs/diff`, `GET /api/vcs/branch`
  for branch and diff evidence.

Capabilities: approvals true, questions true (forms), mcp true, worktrees true,
streaming true.

### 6.2 T3 Code adapter (secondary, feature-flagged)

Transport: the T3 MCP endpoint, for example `https://<environment-address>/mcp`
or a localhost address, using OAuth as described in the T3 outside-agents page.
Only documented tools are used:

- `t3_thread_list` to discover threads (`projectId`, `threadId`, or
  `allProjects: true`).
- `t3_thread_launch` to start a thread for a step.
- `t3_thread_wait` to follow a turn, including the documented exit code 2 for
  "waiting for user input".
- `t3_thread_read` to read the result.

Event source: MCP Events (`io.modelcontextprotocol/events`), which the T3 docs
describe as carrying turn, approval, guest, PR watch and workflow events, polled
or delivered by webhook. The adapter is behind the `runtimes.t3code.enabled`
flag and is verified against the T3 docs in M8 before use.

Implementation note: a local transport, `T3CliAdapter`, drives the running T3
server through the documented `t3 thread start|send|show|list` host scripting
CLI. It was verified live end to end (`demo/t3-live.ts`): Conductor dispatched a
step to a real T3 thread, polled it to completion, and verified the file the
agent wrote in the thread's worktree. The MCP adapter remains the remote path and
still needs an OAuth client.

Capabilities: approvals true, questions true, mcp true, worktrees true,
streaming false (polling).

### 6.3 Generic HTTP adapter (stub)

Implements the interface against a small documented JSON contract:
`GET /sessions`, `GET /sessions/:id`, `POST /sessions/:id/prompt`,
`POST /sessions/:id/interrupt`, `POST /sessions/:id/permission/:requestId`,
`GET /events?cursor=`. It returns `capabilities()` with everything false except
streaming, and is not registered by default.

### 6.4 Runtime event mapping

The normalized vocabulary is fixed. The left column is the runtime signal, the
right column is the normalized type. Exact OpenCode event strings are unverified
until M2 and are marked as such.

| Runtime     | Runtime signal (verified route or documented category)               | Normalized type            |
| ----------- | -------------------------------------------------------------------- | -------------------------- |
| OpenCode    | Session appears or becomes active (`/api/session/active`)            | `session_started`          |
| OpenCode    | Session goes idle (event stream)                                     | `session_idle`             |
| OpenCode    | Assistant turn finishes (event stream)                               | `turn_completed`           |
| OpenCode    | Pending permission (`/api/session/{id}/permission`)                  | `permission_requested`     |
| OpenCode    | Form created (`/api/session/{id}/form`)                              | `question_asked`           |
| OpenCode    | Session error or interrupt                                           | `run_failed`               |
| OpenCode    | Permission reply accepted                                            | `approval_decided`         |
| T3          | Thread launched or created                                           | `session_started`          |
| T3          | `t3_thread_wait` returns a completed turn                            | `turn_completed`           |
| T3          | `t3_thread_wait` returns exit code 2                                 | `question_asked`           |
| T3          | Approval event (`io.modelcontextprotocol/events`, approval category) | `permission_requested`     |
| T3          | Thread turn errors                                                   | `run_failed`               |
| Any         | Lease expired or ownership lost                                      | `lease_lost`               |
| Any         | Kill switch file or CLI stop                                         | `kill_switch`              |
| Integration | Normalized external item                                             | `integration_task_created` |
| Internal    | Approval decided                                                     | `approval_decided`         |
| Internal    | Budget limit reached                                                 | `budget_exhausted`         |

Unknown runtime events are persisted with `type = "runtime.unknown"` plus the raw
payload, counted in metrics, and otherwise ignored. They never change state.

---

## 7. Session policy and classifier

Every session has a mode: `off`, `auto`, `on`.

- `off`: Conductor never attaches. The classifier may still run for display, but
  the decision is `disabled`.
- `auto` (default): classify each request and apply the thresholds.
- `on`: attach to every plan-based request in the workspace (score at or above
  the ask threshold), subject to approval unless the workspace policy has
  auto-accept.

Classification runs on the first meaningful request of a session and re-runs when
the request hash changes. It is deterministic, rule-based, and explainable. No
LLM call is used. If a model classifier is ever enabled as an option, Conductor
logs only the prompt hash and output hash, never the prompt body.

### 7.1 Output

```json
{
  "mode": "auto",
  "score": 50,
  "decision": "ask",
  "reasons": [
    { "rule": "P4_fix_verb", "delta": 15, "matched": "fix" },
    { "rule": "P8_external_system", "delta": 15, "matched": "Sentry" },
    { "rule": "P5_multi_deliverable", "delta": 10, "matched": "check, fix" },
    { "rule": "P9_waiting_on_external", "delta": 10, "matched": "new errors" }
  ],
  "proposedSteps": 4,
  "classifierVersion": "rules-1"
}
```

The score is the clamped sum of reason deltas. Every point of the score is
attributable to a reason. There is no hidden base score.

### 7.2 Rules

Positive rules:

| ID  | Signal                                                                                                               | Weight                                        |
| --- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| P1  | Explicit `/conductor` command                                                                                        | +100, short-circuit                           |
| P2  | Planning language: plan, roadmap, design doc, break it down, proposal                                                | +20                                           |
| P3  | Build verb: build, implement, create, add, develop, ship, refactor, migrate, integrate, rewrite, port                | +20                                           |
| P4  | Fix verb: fix, repair, debug, investigate, resolve                                                                   | +15                                           |
| P5  | Multiple deliverables (list items, distinct named artifacts, or two or more action objects)                          | +10 per deliverable beyond the first, cap +20 |
| P6  | Acceptance language: acceptance, tests, test suite, must pass, verify, criteria, coverage                            | +10                                           |
| P7  | Multi-file or repo-wide scope: across, all files, repo, codebase, module, layer, packages, or two or more file paths | +15                                           |
| P8  | Named external system: Sentry, Linear, Slack, Notion, GitHub, Jira, webhook, Stripe, PagerDuty                       | +15                                           |
| P9  | Waiting on external events: when, watch, monitor, poll, wait for, on new, trigger                                    | +10                                           |
| P10 | Structured steps: numbered list, or three or more imperative sentences                                               | +10                                           |
| P11 | Failure evidence: stack trace, failing test name, error code, log excerpt                                            | +10                                           |
| P12 | Long horizon: migrate, backfill, multi-day, overnight, background, daemon, service, pipeline                         | +10                                           |

Negative rules:

| ID  | Signal                                                                                      | Weight |
| --- | ------------------------------------------------------------------------------------------- | ------ |
| N1  | Pure question: ends with `?` and has no imperative verb                                     | -35    |
| N2  | Explain or lookup: what, why, how, explain, describe, summarize, lookup, difference between | -25    |
| N3  | Small talk under 8 words: hi, hello, thanks, good morning                                   | -60    |
| N4  | Exactly one file path and no P5 or P7                                                       | -15    |
| N5  | Quick language: quick, just, one-liner, tiny, small                                         | -10    |
| N6  | Explicit one-turn request: answer, one question, in one turn, no code                       | -15    |
| N7  | No action verb at all                                                                       | -10    |

The score is `clamp(0, 100, sum(deltas))`. P1 short-circuits to 100.

### 7.3 Thresholds and decisions

Configurable per workspace in `conductor.json` under `classifier`.

| Score     | Decision    | Behavior                                                                                                               |
| --------- | ----------- | ---------------------------------------------------------------------------------------------------------------------- |
| 0 to 29   | `ephemeral` | Run normally. No plan, no lease.                                                                                       |
| 30 to 70  | `ask`       | Ask once. Show reasons and proposed step count. Accept starts Conductor, decline remembers the choice for the session. |
| 71 to 100 | `propose`   | Propose a plan and wait for approval before step one, unless workspace policy is auto-accept.                          |

Mode interactions:

- `off`: decision is `disabled` regardless of score.
- `on`: a score at or above 30 attaches (still with an explicit accept unless
  auto-accept).
- `/conductor promote`: decision `promoted`, attach immediately, keep the
  recorded score and reasons.
- `/conductor detach`: decision `detached`, release the lease, pause the plan.
- Decline: decision `declined`, stored on the session, never asked again for the
  same request hash.

Proposed step count: `clamp(1, 12, 2 + deliverables + (P7 ? 1 : 0) + (P12 ? 2 : 0))`.
It is a proposal for the approval prompt, not a plan.

### 7.4 Classifier test corpus

These are the required real-prompt checks. Expected bands come from the table
above, not from taste.

| Prompt                                                                                                 | Score | Decision  | Why                 |
| ------------------------------------------------------------------------------------------------------ | ----- | --------- | ------------------- |
| "What does the lease table do?"                                                                        | 0     | ephemeral | N1, N2, N7          |
| "Fix the null check in src/foo.ts"                                                                     | 0     | ephemeral | P4 +15, N4 -15      |
| "Fix the flaky lease test: it fails in CI, add a regression test, make the suite pass"                 | 75    | propose   | P3, P4, P5, P6, P11 |
| "Build a REST API with auth, tests, and docs"                                                          | 50    | ask       | P3, P5, P6          |
| "Migrate the Postgres schema to SQLite across the data layer, keep the API stable, run the test suite" | 75    | propose   | P3, P5, P6, P7, P12 |
| "Check Sentry for new errors and fix them"                                                             | 40    | ask       | P4, P5, P8          |
| "/conductor refactor the scheduler"                                                                    | 100   | propose   | P1 short-circuit    |
| "hi"                                                                                                   | 0     | ephemeral | N3                  |

The bands are asserted in tests as ranges, not exact numbers, so a weight tweak
does not make the suite brittle. Explicit properties are asserted exactly:
`/conductor` always yields 100, a pure question always stays below 30, and adding
a positive signal never lowers the score.

---

## 8. SQLite schema

Conventions:

- `id` is a TEXT ULID.
- Timestamps are INTEGER Unix epoch milliseconds, UTC.
- JSON columns are TEXT validated with `json_valid`.
- Every domain table has `created_at` and `updated_at`.
- WAL, foreign keys, busy timeout, versioned migrations.

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;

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
```

### 8.1 Index rationale

- Every `dedupe_key` is unique, plus `events(source, source_event_id)` and
  `tasks(source, source_id)`.
- Queue queries use `steps(status, priority)`, `runs(status)`,
  `outbox(status, available_at)`, `events(status, received_at)` and the partial
  `leases(expires_at)`.
- Every foreign key column has an index, directly or as the leading column of a
  composite index.
- `approvals(status, expires_at)` drives expiry sweeps.
- `artifacts(sha256)` supports content addressing.

### 8.2 Migration policy

Migrations are numbered SQL files applied in a transaction, recorded in
`schema_migrations`. Forward-only. A migration that fails rolls back and stops
the daemon. There is no automatic down migration; recovery is a backup plus a
forward fix. The database file is opened with `foreign_keys = ON` on every
connection.

---

## 9. State machines

All transitions are executed inside a transaction with a `WHERE status = :from`
guard. A transition that affects zero rows is a lost race and is not retried
blindly.

### 9.1 Plan

States: `draft`, `awaiting_approval`, `active`, `paused`, `blocked`, `done`,
`cancelled`.

| From                    | Trigger | Guard                                                       | To                | Side effects                                 |
| ----------------------- | ------- | ----------------------------------------------------------- | ----------------- | -------------------------------------------- |
| draft                   | submit  | plan has at least one step and is a DAG                     | awaiting_approval | create `plan_approval`, enqueue notification |
| draft                   | cancel  | user or kill switch                                         | cancelled         | audit                                        |
| awaiting_approval       | approve | approval approved, or policy `auto_accept_plans`            | active            | audit, enqueue scheduler wake                |
| awaiting_approval       | deny    | approval denied                                             | cancelled         | audit                                        |
| awaiting_approval       | expiry  | approval expired and `cancel_on_expiry` (default true)      | cancelled         | audit                                        |
| active                  | pause   | user pause                                                  | paused            | stop dispatch, interrupt optional            |
| paused                  | resume  | user resume                                                 | active            | enqueue scheduler wake                       |
| active                  | block   | a step is blocked and plan policy is `stop` (default)       | blocked           | notify                                       |
| blocked                 | unblock | blocking step left blocked                                  | active            | enqueue scheduler wake                       |
| active                  | finish  | no step in pending/ready/running/repairing and none blocked | done              | set completed_at                             |
| active, paused, blocked | cancel  | user, kill switch, hard budget                              | cancelled         | cancel steps and runs                        |
| done, cancelled         | any     | none                                                        | terminal          | none                                         |

### 9.2 Step

States: `pending`, `ready`, `running`, `verifying`, `done`, `repairing`,
`blocked`, `cancelled`.

| From            | Trigger             | Guard                                             | To        | Side effects                                            |
| --------------- | ------------------- | ------------------------------------------------- | --------- | ------------------------------------------------------- |
| pending         | deps_met            | every dependency is done                          | ready     | enqueue scheduler wake                                  |
| pending         | cancel              | plan cancelled                                    | cancelled | audit                                                   |
| ready           | dispatch            | lease acquired, budget allows, concurrency allows | running   | create run queued then running, increment attempt_count |
| ready           | cancel              | plan cancelled                                    | cancelled | audit                                                   |
| running         | run_succeeded       | run status succeeded                              | verifying | enqueue verification                                    |
| running         | run_failed          | run failed, attempts remain, retryable            | repairing | store failure                                           |
| running         | run_failed          | run failed, attempts exhausted or non-retryable   | blocked   | notify                                                  |
| running         | run_uncertain       | lease lost or daemon restart                      | running   | run stays uncertain until reconciliation                |
| running         | reconcile_abandoned | run cancelled or unrecoverable, attempts remain   | ready     | create next run                                         |
| verifying       | pass                | every acceptance criterion passes                 | done      | artifact, budget settle, wake dependents                |
| verifying       | fail_retry          | failure, attempts remain, retryable               | repairing | store failure and diff                                  |
| verifying       | fail_block          | failure, attempts exhausted or non-retryable      | blocked   | notify                                                  |
| repairing       | repair_dispatch     | attempts remain and budget allows                 | running   | new run with repair prompt                              |
| repairing       | block               | no attempts or budget                             | blocked   | notify                                                  |
| blocked         | unblock             | human unblock or external condition resolved      | ready     | audit                                                   |
| blocked         | cancel              | plan cancelled or user                            | cancelled | audit                                                   |
| done, cancelled | any                 | none                                              | terminal  | none                                                    |

### 9.3 Run

States: `queued`, `running`, `succeeded`, `failed`, `uncertain`, `cancelled`.

| From                         | Trigger        | Guard                                      | To        | Side effects          |
| ---------------------------- | -------------- | ------------------------------------------ | --------- | --------------------- |
| queued                       | start          | lease owned, prompt recorded in attempts   | running   | set started_at        |
| queued                       | cancel         | lease lost or budget exhausted             | cancelled | ended_at              |
| running                      | turn_completed | runtime reports success                    | succeeded | ended_at, token usage |
| running                      | run_failed     | runtime error or nonzero exit              | failed    | ended_at, failure     |
| running                      | uncertain      | daemon restart or lease lost while running | uncertain | never succeeded       |
| running                      | interrupt      | user or kill switch                        | cancelled | ended_at              |
| uncertain                    | reconcile_ok   | runtime evidence shows the turn completed  | succeeded | ended_at              |
| uncertain                    | reconcile_fail | runtime evidence shows failure             | failed    | ended_at              |
| uncertain                    | reconcile_lost | no evidence and plan active                | cancelled | step decides retry    |
| succeeded, failed, cancelled | any            | none                                       | terminal  | none                  |

Rule: recovery may only move `running` to `uncertain`. Only runtime evidence may
move `uncertain` to `succeeded` or `failed`.

### 9.4 Approval

States: `pending`, `approved`, `denied`, `expired`, `cancelled`.

| From    | Trigger | Guard                               | To        | Side effects                          |
| ------- | ------- | ----------------------------------- | --------- | ------------------------------------- |
| pending | approve | now < expires_at, first answer wins | approved  | decided_at, decided_by, reason, audit |
| pending | deny    | now < expires_at, first answer wins | denied    | decided_at, decided_by, reason, audit |
| pending | expire  | now >= expires_at                   | expired   | audit, notify                         |
| pending | cancel  | parent plan or step cancelled       | cancelled | audit                                 |

First answer wins is a single conditional update:
`UPDATE approvals SET status = :answer ... WHERE id = :id AND status = 'pending'`.
The loser sees zero rows and reports "already decided".

### 9.5 Task

States: `new`, `planned`, `in_progress`, `done`, `dropped`.

| From        | Trigger      | Guard                              | To          | Side effects |
| ----------- | ------------ | ---------------------------------- | ----------- | ------------ |
| new         | plan_created | plan references task               | planned     | audit        |
| new         | drop         | duplicate, irrelevant, or disabled | dropped     | audit        |
| planned     | start        | first step run starts              | in_progress | audit        |
| planned     | drop         | cancelled                          | dropped     | audit        |
| in_progress | finish       | plan done or external item closed  | done        | audit        |
| in_progress | drop         | cancelled                          | dropped     | audit        |

### 9.6 Lease

States: `active` (`released_at IS NULL`, `expires_at > now`), `expired`
(`expires_at <= now`), `released` (`released_at` set).

| From    | Trigger   | Guard                           | To       | Side effects                        |
| ------- | --------- | ------------------------------- | -------- | ----------------------------------- |
| none    | acquire   | no unreleased lease for session | active   | insert row                          |
| active  | heartbeat | owner matches, unreleased       | active   | extend expires_at                   |
| active  | release   | owner matches                   | released | set released_at                     |
| active  | expiry    | now >= expires_at               | expired  | none yet                            |
| expired | recover   | startup or sweep                | released | set released_at, enqueue lease_lost |

Ownership check for every drive action:
`owner_id = :me AND released_at IS NULL AND expires_at > :now`.

### 9.7 Outbox item

States: `pending`, `processing`, `done`, `failed`.

| From       | Trigger  | Guard                 | To         | Side effects                    |
| ---------- | -------- | --------------------- | ---------- | ------------------------------- |
| pending    | claim    | available_at <= now   | processing | locked_until = now + lease      |
| processing | complete | side effect committed | done       | none                            |
| processing | retry    | error, attempts < max | pending    | attempts++, backoff, last_error |
| processing | give_up  | attempts >= max       | failed     | alert, dead letter              |
| processing | recover  | locked_until <= now   | pending    | attempts++                      |

---

## 10. Event model and durable outbox

### 10.1 Normalized event types

`session_started`, `session_idle`, `turn_completed`, `permission_requested`,
`question_asked`, `run_failed`, `integration_task_created`, `approval_decided`,
`budget_exhausted`, `lease_lost`, `kill_switch`.

Every event row has `source`, `source_event_id`, `type`, `payload_json`,
`dedupe_key`, `received_at`.

### 10.2 Ingest

1. Normalize the runtime or integration payload.
2. Compute `dedupe_key = source + ":" + source_event_id` (or a hash of the raw
   payload when no source id exists).
3. In one transaction: `INSERT OR IGNORE` the event and `INSERT OR IGNORE` an
   outbox row whose `dedupe_key` is derived from the event.
4. Commit. A duplicate delivery inserts nothing and changes nothing.

### 10.3 Process

1. Claim an outbox row with `UPDATE ... WHERE status = 'pending' AND available_at <= now`.
2. Load the event. Skip if already processed.
3. Apply the state change and write the audit entry in one transaction.
4. In the same transaction, set the event `processed_at` and the outbox row
   `status = 'done'`.
5. On error, roll back and reschedule with exponential backoff and jitter.

Replaying the same event twice must produce the same state. This is tested by
processing each event twice and comparing a database snapshot.

### 10.4 Event to handler map

| Event                    | Handler                                                  |
| ------------------------ | -------------------------------------------------------- |
| session_started          | upsert session, run classifier if a first request exists |
| session_idle             | reconcile the active run for the session                 |
| turn_completed           | mark run succeeded, move step to verifying               |
| permission_requested     | create `permission_reply` approval, route to broker      |
| question_asked           | create approval or reply through the broker              |
| run_failed               | mark run failed, move step to repairing or blocked       |
| integration_task_created | create task, optionally propose a plan                   |
| approval_decided         | wake the plan or run waiting on it                       |
| budget_exhausted         | pause plan or block step per policy                      |
| lease_lost               | mark owned runs uncertain, stop dispatch                 |
| kill_switch              | cancel dispatch, interrupt if policy says so             |

---

## 11. Leases, recovery, concurrency

- `owner_id = hostname:pid:process_start_ms`.
- Lease TTL default 60 seconds, heartbeat every 20 seconds.
- Only the lease owner drives a session. The scheduler acquires a lease before
  dispatching a prompt.
- A second daemon can run, but it cannot drive a leased session.

Startup recovery, in order, in one transaction where possible:

1. Set `released_at` on leases where `expires_at <= now` and enqueue
   `lease_lost`.
2. Mark every `running` run as `uncertain`.
3. Enqueue a reconcile job for each uncertain run.
4. Recompute `ready` steps whose dependencies are done.
5. Reset `processing` outbox rows with `locked_until <= now` to `pending`.
6. Reset `processing` events to `pending`.
7. Expire overdue approvals.
8. Drain the outbox.

Reconciliation reads runtime evidence (`getSession`, thread read, or the event
log) and only then resolves an uncertain run. If evidence is unavailable, the
run becomes cancelled and the step returns to ready when attempts remain, or
blocked when they do not.

Concurrency: `max_concurrent` is enforced by counting `runs.status = 'running'`
for the budget scope inside the dispatch transaction.

---

## 12. Scheduler

Loop:

1. Check the kill switch.
2. Find `ready` steps ordered by plan priority, step priority, `created_at`.
3. For each, check plan status is `active`, budget and concurrency allow, and a
   lease can be acquired.
4. Compose the prompt, record the attempt, dispatch, and mark the run running.
5. Sleep until the next timer, event, or outbox wake. No busy polling.

A step is never dispatched twice concurrently: the transition `ready -> running`
is guarded by status and a unique run `(step_id, attempt)`.

---

## 13. Prompt composer

Sections, in order, with a default budget of 12,000 tokens:

| Section             | Budget share | Content                                                           |
| ------------------- | ------------ | ----------------------------------------------------------------- |
| Goal                | 10%          | Plan goal and step title                                          |
| Current step        | 15%          | Description and stable step key                                   |
| Acceptance criteria | 10%          | Exact commands, files, or rubric                                  |
| Constraints         | 10%          | Workspace policy, branch rules, no-push rules                     |
| Relevant context    | 35%          | Artifacts, file excerpts, plan neighbors, task body               |
| Previous attempt    | 15%          | Failure summary, exit code, last N lines, diff since last success |
| What not to do      | 5%           | Explicit exclusions, known dead ends                              |

Rules:

- Reserve 300 tokens for the closing verification block, outside the shares.
- Old runs are summarized, never included raw. `runs.summary` is the summary.
- File context comes from artifacts and explicit file reads, never from the full
  transcript.
- The prompt always ends with the exact verification command and the expected
  result.
- Secrets are scanned and redacted before assembly. A matching secret is
  replaced with `[REDACTED]`, the composed prompt is flagged `redacted`, and only
  the prompt hash is recorded. The secret never enters the prompt.
- The assembled prompt is hashed into `attempts.prompt_hash`; the body is not
  logged.

---

## 14. Verification and repair

### 14.1 Acceptance kinds

```json
[
  {
    "kind": "command",
    "command": "bun test test/leases.test.ts",
    "cwd": ".",
    "timeoutMs": 600000,
    "expectedExit": 0,
    "expectedStdout": "0 fail"
  },
  { "kind": "file", "path": "src/leases.ts", "exists": true, "contains": "withLease" },
  { "kind": "model", "rubric": "The diff removes the race and adds a test.", "maxTokens": 800 }
]
```

Commands are preferred. The model kind is a last resort and logs only hashes.

### 14.2 Execution

- Run in the workspace root with a cleaned environment and a timeout.
- Kill the whole process group on timeout.
- Capture stdout, stderr, exit code, and duration as an artifact.
- Path checks resolve `realpath` and must stay under the workspace root.

### 14.3 Repair

On failure with attempts remaining:

1. Build a repair prompt containing the failing command, exit code, last 50
   lines of output, and the diff since the last successful run.
2. Set step `repairing`, then dispatch a new run.
3. Keep the failure in `attempts.failure_json`.

Non-retryable failures, detected deterministically: command not found, missing
credential or auth error, permission denied, invalid acceptance command, and a
workspace path that fails validation. These go straight to `blocked` with a
reason and a notification, without burning attempts.

After `max_attempts`, the step is blocked and the plan is blocked if the policy
is `stop` (default).

---

## 15. Integrations

```ts
export interface Integration {
  readonly id: string;
  fetchEvents(cursor: string | null): Promise<NormalizedEvent[]>;
  ack(cursor: string): Promise<void>;
  healthCheck(): Promise<Health>;
}
```

| Integration | Reads                                     | Writes                                                          | Cursor             | Dedupe key                                   |
| ----------- | ----------------------------------------- | --------------------------------------------------------------- | ------------------ | -------------------------------------------- |
| linear      | Issues and comments                       | Plan link and PR link as comments when enabled                  | `updatedAt`        | `linear:issue:<id>:<updatedAt>`              |
| sentry      | New and regressed issues with stack trace | None by default                                                 | Last seen          | `sentry:issue:<id>:<firstSeen>`              |
| slack       | Messages and thread replies               | Notifications and approvals by default; tasks only when enabled | `ts`               | `slack:<channel>:<ts>`                       |
| notion      | Pages and database rows                   | Only when `write_enabled`                                       | `last_edited_time` | `notion:<page_id>:<last_edited_time>`        |
| github      | Issues and pull requests                  | Optional comments                                               | `updated_at`       | `github:<repo>:<type>:<number>:<updated_at>` |

Rules:

- One external event creates at most one task, enforced by the unique dedupe key.
- Fields are normalized; the raw payload stays in `events.payload_json`.
- Rate limits are respected with exponential backoff and jitter.
- Every API is mocked in tests.
- Integration cursors are only acked after the events are durably inserted.

---

## 16. Approval broker

Approval kinds: `plan_approval`, `step_approval`, `permission_reply`,
`merge_approval`, `budget_increase`, `destructive_action`.

Channels: CLI, Slack DM, T3 Code thread message, MCP, local HTTP.

- The first channel to answer wins, enforced by the conditional update.
- `decided_by` and `reason` are recorded.
- Approvals expire; default 30 minutes for plan approval, 10 minutes for
  permission replies, 24 hours for merge approval. Configurable.
- Merge and destructive actions are never auto-approved, regardless of policy.
- A destructive action carries a one-time approval token. Only its hash is
  stored in `approvals.token_hash`.

---

## 17. Budgets and safety

Budgets exist per workspace, per plan, and per day (UTC). Each has max tokens,
max wall minutes, max attempts and max concurrent runs.

- Dispatch reserves budget in the same transaction as the run start.
- Run end writes a `budget_ledger` row and settles usage.
- Exhaustion raises `budget_exhausted`, which pauses the plan or blocks the step
  according to policy.

Safety rules:

- Global kill switch: `KILL` in the workspace's state folder (outside the project), plus
  `conductor stop`.
- No push to the default branch. Branch prefix `conductor/`.
- No force push. No branch deletion.
- Merge requires human approval.
- Secrets come from a mode 600 env file, never SQLite, logs, or prompts.
- Tokens and prompt bodies are redacted in logs.
- The HTTP listener binds to 127.0.0.1 and requires a bearer token.

---

## 18. MCP server tools

Each tool has a JSON schema, a clear description, structured errors
(`{ code, message, retryable, details }`), and an audit entry.

| Tool                    | Purpose                                           | Destructive |
| ----------------------- | ------------------------------------------------- | ----------- |
| conductor_status        | Daemon health, queue depth, blocked steps         | no          |
| conductor_sessions_list | List sessions with mode and classification        | no          |
| conductor_session_get   | One session with reasons and plan link            | no          |
| conductor_classify      | Run the classifier on a request without attaching | no          |
| conductor_plan_create   | Create a draft plan                               | no          |
| conductor_plan_get      | Plan with steps and status                        | no          |
| conductor_plan_update   | Change an active plan (versioned diff)            | yes         |
| conductor_plan_approve  | Approve a plan                                    | no          |
| conductor_next_step     | Return the next ready step                        | no          |
| conductor_step_start    | Start a step manually                             | no          |
| conductor_step_done     | Mark a step done with evidence                    | yes         |
| conductor_step_block    | Block a step with a reason                        | yes         |
| conductor_task_create   | Create a manual task                              | no          |
| conductor_task_list     | List tasks                                        | no          |
| conductor_approval_list | List pending approvals                            | no          |
| conductor_approve       | Approve a pending approval                        | conditional |
| conductor_deny          | Deny a pending approval                           | no          |
| conductor_budget_get    | Budget usage                                      | no          |
| conductor_stop          | Stop dispatch, optionally cancel                  | yes         |

Destructive tools require an `approval_token` argument that matches a pending
approval's `token_hash`. `conductor_approve` requires the token only for
`merge_approval` and `destructive_action`.

---

## 19. CLI

```
conductor daemon
conductor status
conductor sessions
conductor attach <session>
conductor detach <session>
conductor plan create|show|approve|pause|resume
conductor step next|done|block
conductor task list|create
conductor approvals
conductor approve|deny
conductor budget
conductor stop
conductor mcp
conductor doctor
```

Exit codes: 0 success, 1 general error, 2 invalid input, 3 not found, 4 approval
required, 5 conflict (already decided or lease held).

---

## 20. HTTP API

Bind 127.0.0.1. Bearer token on every route. JSON errors with a stable `code`.

| Method | Path                   | Purpose                                     |
| ------ | ---------------------- | ------------------------------------------- |
| GET    | /health                | Liveness, version, database check           |
| GET    | /status                | Queue depth, leases, blocked steps, budgets |
| GET    | /sessions              | List sessions                               |
| GET    | /sessions/:id          | One session                                 |
| POST   | /sessions/:id/classify | Classify a request                          |
| POST   | /sessions/:id/promote  | Promote to plan-based                       |
| POST   | /sessions/:id/detach   | Detach and release lease                    |
| GET    | /plans                 | List plans                                  |
| POST   | /plans                 | Create a draft plan                         |
| GET    | /plans/:id             | Plan with steps                             |
| POST   | /plans/:id/approve     | Approve                                     |
| POST   | /plans/:id/pause       | Pause                                       |
| POST   | /plans/:id/resume      | Resume                                      |
| GET    | /steps                 | List steps by status                        |
| POST   | /steps/:id/done        | Mark done with evidence                     |
| POST   | /steps/:id/block       | Block with reason                           |
| GET    | /approvals             | List pending                                |
| POST   | /approvals/:id/approve | Approve                                     |
| POST   | /approvals/:id/deny    | Deny                                        |
| GET    | /budgets               | Budget usage                                |
| GET    | /events                | Recent events                               |
| POST   | /stop                  | Kill switch                                 |

---

## 21. Configuration

One JSON file per workspace, `conductor.json`, plus environment overrides
(`CONDUCTOR_*`). JSON is chosen over TOML because Bun and TypeScript parse it
with no dependency and it can be validated against a JSON Schema.

```json
{
  "runtime": { "id": "opencode", "baseUrl": "http://127.0.0.1:49374", "t3code": { "enabled": false } },
  "integrations": { "linear": false, "sentry": false, "slack": false, "notion": false, "github": false },
  "classifier": { "askThreshold": 30, "proposeThreshold": 71, "version": "rules-1" },
  "budgets": { "workspace": { "maxTokens": 2000000, "maxMinutes": 480, "maxAttempts": 40, "maxConcurrent": 2 } },
  "approvals": { "channels": ["cli"], "planExpiryMinutes": 30, "permissionExpiryMinutes": 10 },
  "prompt": { "tokenBudget": 12000 },
  "policy": { "autoAcceptPlans": false, "blockPlanOnBlockedStep": true },
  "logging": { "level": "info", "redactPromptBodies": true }
}
```

Precedence: defaults, then `conductor.json`, then environment variables, then
CLI flags.

---

## 22. Security

- Local-first. No public listener by default.
- Token auth on every HTTP and MCP route. Token file mode 0600.
- Path validation: artifact and workspace paths are resolved with `realpath`
  and must stay under their configured root.
- No shell interpolation from model output. Verification commands come from an
  approved plan; a command proposed by the agent becomes a `step_approval`.
- Secrets from an env file with mode 600. Redaction list applied to logs,
  prompts, and errors.
- Approval tokens are stored as hashes and are single use.

---

## 23. Observability

Structured JSON logs with stable fields: `ts`, `level`, `component`,
`daemon_id`, `session_id`, `plan_id`, `step_id`, `run_id`, `event_id`, `msg`,
`duration_ms`, `error_code`.

Metrics: runs started and finished, failures, retries, tokens, minutes, queue
depth, blocked steps, uncertain runs, lease expiries, outbox dead letters.

`conductor doctor` checks: database integrity and migration version, runtime
reachability and capabilities, integration health, disk free space, clock skew
against the runtime, expired leases, and kill switch state.

---

## 24. The three riskiest parts and how they will be tested

### Risk 1: exactly-once effects across crashes and duplicate delivery

Why risky: the daemon can die between a side effect and its bookkeeping, and
integrations can deliver the same event twice. A double-dispatched run wastes
money and can corrupt a plan.

Tests:

- Unit: dedupe key computation and `INSERT OR IGNORE` behavior.
- Property (fast-check): replaying any event sequence twice produces identical
  database snapshots.
- Chaos: kill the process at every outbox step (before side effect, after side
  effect but before commit, after commit but before mark) with a fault-injection
  hook, then restart and assert no duplicate run and no lost event.
- Integration: duplicate Linear delivery produces one task.
- Assertion: a run can never be created twice for the same `(step_id, attempt)`.

### Risk 2: lease ownership and recovery (split brain)

Why risky: two daemons, a paused process, or clock skew can let a stale owner
drive a session, or let a recovered daemon mark a live run as done.

Tests:

- Unit: acquire, heartbeat, expiry, release, and the conditional ownership check.
- Property: at most one active lease per session under arbitrary interleavings of
  acquire, expire, release.
- Chaos: two daemons on one database, one paused past its TTL, then resumed.
  The resumed one must lose ownership and its run must become uncertain.
- Assertion: recovery never turns `running` into `succeeded`; only runtime
  evidence can resolve `uncertain`.
- Clock skew test with an injected clock.

### Risk 3: the classifier attaching when it should not

Why risky: it is the master switch between an intelligent server and a runaway
loop that starts a plan for every question.

Tests:

- Golden corpus: the prompts in section 7.4, asserted as bands.
- Exact properties: `/conductor` yields 100; a pure question stays under 30;
  adding a positive rule never lowers the score; every score equals the clamped
  sum of its reasons.
- Explainability: every non-zero score has at least one reason, and every reason
  cites a matched span.
- Threshold configuration: changing thresholds changes decisions, never scores.
- Mode: `off` never attaches, `on` attaches at or above the ask threshold, and a
  decline is remembered for the session.
- Regression: a corpus of real prompts captured from usage, with expected
  decisions reviewed by a human before being committed.

---

## 25. Milestones

| Milestone | Deliverable                                                      | Stop condition |
| --------- | ---------------------------------------------------------------- | -------------- |
| M0        | This design document                                             | Stop           |
| M1        | SQLite schema, migrations, state machines, unit tests            | Stop           |
| M2        | OpenCode adapter, event loop, leases, recovery, fake runtime     | Stop           |
| M3        | Prompt composer, verification runner, repair loop                | Stop           |
| M4        | Classifier and session policy with ephemeral vs plan-based tests | Stop           |
| M5        | MCP server and CLI                                               | Stop           |
| M6        | Linear adapter                                                   | Stop           |
| M7        | Sentry, Slack, Notion adapters behind flags                      | Stop           |
| M8        | T3 Code adapter behind a flag                                    | Stop           |
| M9        | End-to-end and chaos tests, docs, demo script                    | Stop           |

M9's end-to-end test: a three-step plan where step two fails once and is
repaired, a duplicate Linear event arrives, the daemon restarts mid-plan, and
the plan ends `done`.

---

## 26. Assumptions

Every assumption made while producing this design. Each one is a decision to
revisit when its milestone arrives.

| ID  | Assumption                                                                                                                                 | Why                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| A1  | The project is greenfield TypeScript on Bun.                                                                                               | The repository is empty; Bun 1.3.14 is available and gives SQLite, tests, and an HTTP server with no dependencies. |
| A2  | `bun:sqlite`, `bun:test`, `Bun.serve`, and Biome are the stack.                                                                            | Built-in where possible, one tool for lint and format.                                                             |
| A3  | IDs are TEXT ULIDs and timestamps are epoch milliseconds UTC.                                                                              | Sortable IDs, portable timestamps, no timezone ambiguity.                                                          |
| A4  | The OpenCode server exposes the documented `/api` routes and a bearer-auth scheme.                                                         | The API page documents the routes; the exact auth setup is not in the fetched pages and is verified in M2.         |
| A5  | OpenCode event type strings are not documented on the fetched page and will be pinned in M2.                                               | The API page lists `GET /api/event` but not the event payload vocabulary.                                          |
| A6  | A T3 thread is the session analogue, and the T3 MCP endpoint is reachable with OAuth.                                                      | Documented in the T3 outside-agents page.                                                                          |
| A7  | T3 event payload shapes are verified in M8 before the adapter is enabled.                                                                  | The docs name event categories, not exact schemas.                                                                 |
| A8  | A workspace root is a git checkout, so branch safety rules are enforceable.                                                                | The mission specifies branch rules and PR links; non-git workspaces will be read-only for VCS actions.             |
| A9  | One SQLite database per daemon installation, with WAL and a single writer.                                                                 | Simplest reliable local design; leases make a second daemon safe.                                                  |
| A10 | The classifier is rule-based and deterministic; no model is used.                                                                          | The mission allows a model only if a rule-based score cannot decide, and requires explainability.                  |
| A11 | The classifier runs on the first meaningful request, and "meaningful" means a non-empty user message that is not a command acknowledgment. | The mission says first meaningful request but does not define it.                                                  |
| A12 | Declining an approval is remembered for the session by request hash, not forever.                                                          | The mission says "for this session"; a changed request is reclassified.                                            |
| A13 | Metric token usage comes from runtime reports; when absent, tokens are estimated from text length and marked as an estimate.               | Not all runtimes report usage per turn.                                                                            |
| A14 | A plan is blocked when any step is blocked, by default.                                                                                    | The mission says a blocked step stops the plan unless policy says otherwise.                                       |
| A15 | Approvals expire and an expired plan approval cancels the plan by default.                                                                 | Keeps state deterministic; configurable.                                                                           |
| A16 | Integration write-back is disabled by default and enabled per integration.                                                                 | Least privilege; the mission makes Notion read-only by default and Slack task creation explicit.                   |
| A17 | `fast-check` is the only test dependency, plus `@modelcontextprotocol/sdk` and `zod` for M5.                                               | Property tests are required; the MCP SDK is the boring way to implement the server. Each is justified in one line. |
| A18 | The HTTP API and MCP server are separate surfaces over one service layer.                                                                  | Avoids duplicating rules between the CLI, MCP, and HTTP.                                                           |
| A19 | The daemon is single-process; horizontal scale is only safe via leases, not assumed.                                                       | The mission asks for one local service, not a cluster.                                                             |
| A20 | The design doc is the only artifact of M0, and no product code is written.                                                                 | The mission says stop after Phase 0.                                                                               |

---

## 27. Ambiguities resolved with the simplest option

| Ambiguity                             | Choice                                                      | Reason                                                                             |
| ------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| TOML or JSON config                   | JSON (`conductor.json`)                                     | Zero dependency, schema-validatable, Bun-native.                                   |
| `budgets.scope` without an identifier | Added `scope_id`                                            | A scope needs an id to be unique.                                                  |
| `leases` had no release marker        | Added `acquired_at` and `released_at`                       | Needed for a partial unique index and for history.                                 |
| `events` had no processing state      | Added `status`, `attempts`, `last_error`                    | Needed for retry and dead-letter visibility.                                       |
| `approvals` had no expiry or token    | Added `expires_at` and `token_hash`                         | Expiry is required, and destructive tools need an approval token.                  |
| `outbox` had no lock or error fields  | Added `locked_until`, `last_error`, `dedupe_key`            | Claim, retry, and idempotent enqueue.                                              |
| Classifier history                    | Latest classification on `sessions`, history in `audit_log` | Satisfies "store classification, score, reasons and decision" without a new table. |
| `uncertain` as a run state            | Non-terminal until reconciled                               | Preserves the rule that recovery never declares success.                           |

---

## 28. Verification status of this document

- Verified from primary sources: the OpenCode and T3 URLs in section 1, the
  toolchain versions in section 2, and the repository being empty.
- Inferred: the stack choices, schema details, and score weights, all recorded as
  assumptions or design decisions.
- Unverified: exact OpenCode event names and T3 event payload shapes, to be
  pinned in M2 and M8 respectively.

No code was written in Phase 0.
