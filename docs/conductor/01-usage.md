# Conductor usage

This document covers configuration and the three surfaces: CLI, MCP, HTTP.

## Configuration

Conductor needs no setup: its rules are built in, not configured. Point it at
a project and it runs.

The few choices that are yours (which agent and model run, tokens) are made
with Conductor's own commands, such as `conductor models set execute <model>`.
Conductor keeps them in one settings file in its state folder
(`<state>/settings.json`, mode 0600) that it writes itself; you never edit it
and no project can supply it. The owner's `CONDUCTOR_*` environment variables
apply on top. `--config <file>` names a different settings file; one inside
the project is refused.

A `conductor.json` in the project is **never read**. Conductor logs one warning
that it is ignored, and nothing else happens.

Many settings below still exist today. They are being cut down to the owner
choices only: anything that changes how strict Conductor is will stop being a
setting at all (see the enforcement plan, PR-2). The settings shape:

```json
{
  "workspaceRoot": "/path/to/workspace",
  "databasePath": "/path/outside/the/workspace/conductor.db",
  "runtime": { "id": "opencode", "baseUrl": "http://127.0.0.1:49374", "token": "{env:OPENCODE_TOKEN}" },
  "integrations": {
    "linear": { "enabled": false },
    "sentry": { "enabled": false },
    "slack": { "enabled": false },
    "notion": { "enabled": false },
    "github": { "enabled": false }
  },
  "classifier": { "askThreshold": 30, "proposeThreshold": 71 },
  "budgets": { "workspace": { "maxTokens": 2000000, "maxMinutes": 480, "maxAttempts": 40, "maxConcurrent": 2 } },
  "approvals": { "channels": ["cli"], "planExpiryMinutes": 30, "permissionExpiryMinutes": 10, "mergeExpiryMinutes": 1440 },
  "prompt": { "tokenBudget": 12000 },
  "policy": { "blockPlanOnBlockedStep": true },
  "logging": { "level": "info", "redactPromptBodies": true },
  "http": { "port": 7717 },
  "daemon": { "tickMs": 1000, "leaseTtlMs": 60000, "heartbeatMs": 20000, "maxConcurrent": 2 }
}
```

Environment overrides: `CONDUCTOR_RUNTIME`, `CONDUCTOR_DATABASE`,
`CONDUCTOR_WORKSPACE`, `CONDUCTOR_HTTP_PORT`, `CONDUCTOR_HTTP_TOKEN`,
`CONDUCTOR_LOG_LEVEL`, `CONDUCTOR_ASK_THRESHOLD`, `CONDUCTOR_PROPOSE_THRESHOLD`,
`CONDUCTOR_PROMPT_BUDGET`, `CONDUCTOR_KILL`.

## Session policy

Every session has a mode: `off`, `auto` (default), `on`.

The classifier scores the first meaningful request from 0 to 100 and returns
`ephemeral` (below 30), `ask` (30 to 70), or `propose` (71 and above). An
explicit `/conductor` scores 100. Every point is attributable to a named reason.

```sh
conductor classify "Build a REST API with auth, tests, and docs"
```

Attaching is never silent:

```sh
conductor attach <session-id>          # explicit
conductor plan create ...              # requires an attached session
```

MCP also exposes `conductor_classify`, `conductor_session_get` and the approval
tools.

## From an idea to merged work

```sh
conductor run "Build a page that shows the weather"
```

Run it in the project's folder, which may be empty. Conductor makes the folder a git
repository when it is not one, plans the idea, builds it, checks it and merges it. The
idea is stored first: after Ctrl-C or a crash, `conductor run` continues it. An agent
that is down, a reply that never comes and a plan that cannot be read are tried again
without end. When `conductor daemon` already works in the project, `run` hands it the
idea and shows its progress.

## CLI

```
conductor run "<idea>"
conductor daemon
conductor status
conductor sessions
conductor attach <session>
conductor detach <session>
conductor classify <request>
conductor plan create --session <id> --title <t> --goal <g> --steps-file steps.json
conductor plan show <plan-id>
conductor plan approve <plan-id>
conductor plan pause|resume <plan-id>
conductor step next|start|done|block <step-id>
conductor task list|create
conductor approvals
conductor approve <approval-id>
conductor deny <approval-id>
conductor budget
conductor events
conductor tick
conductor stop | resume
conductor doctor
conductor mcp
```

`steps.json` is an array of steps:

```json
[
  {
    "key": "s1",
    "title": "Fix the lease race",
    "description": "Remove the double acquire in src/leases.ts.",
    "acceptance": [{ "kind": "command", "command": "bun test test/leases.test.ts" }],
    "dependsOn": [],
    "priority": 0,
    "maxAttempts": 3
  }
]
```

## MCP

`conductor mcp` speaks JSON-RPC over stdio (newline-delimited). Tools:

`conductor_status`, `conductor_sessions_list`, `conductor_session_get`,
`conductor_classify`, `conductor_plan_create`, `conductor_plan_get`,
`conductor_plan_update`, `conductor_plan_approve`, `conductor_next_step`,
`conductor_step_start`, `conductor_step_done`, `conductor_step_block`,
`conductor_task_create`, `conductor_task_list`, `conductor_approval_list`,
`conductor_approve`, `conductor_deny`, `conductor_budget_get`, `conductor_stop`.

Destructive tools (`plan_update`, `step_done`, `step_block`, `stop`) require an
`approvalToken`. Calling one without a token creates a `destructive_action`
approval and returns `approval_required` with the approval id. A human approves
it (`conductor approve <id>`), receives a one-time token, and hands it back.

MCP server configuration in OpenCode:

```jsonc
{
  "mcp": {
    "servers": {
      "conductor": {
        "type": "local",
        "command": ["bun", "run", "/path/to/conductor/bin/conductor.ts", "mcp"]
      }
    }
  }
}
```

## Where Conductor keeps its state

Everything Conductor trusts lives outside the project it drives, because the
agent working in that project can read and write every file there:

| What | Where |
|---|---|
| Database | `<state>/workspaces/<name>-<hash>/conductor.db` (unless `databasePath` is set) |
| Owner settings (models, tokens) | `<state>/settings.json`, written by Conductor's own commands |
| HTTP token | `<state>/workspaces/<name>-<hash>/token` |
| Kill switch | `<state>/workspaces/<name>-<hash>/KILL` |
| Daemon lock | `<state>/workspaces/<name>-<hash>/daemon.lock` |
| Recorded step commands (`record: true`) | `<state>/workspaces/<name>-<hash>/evidence/steps/<step>/<run>/` |
| Final-gate evidence and plan videos | `<state>/workspaces/<name>-<hash>/evidence/plans`, `videos` |
| Failure frames | `<state>/workspaces/<name>-<hash>/frames/<step>/` |

`<state>` is `CONDUCTOR_STATE_HOME` when set, else
`~/Library/Application Support/Conductor` on macOS and
`$XDG_STATE_HOME/conductor` (default `~/.local/state/conductor`) elsewhere.
`<hash>` is the first 16 hex characters of the SHA-256 of the workspace's real
path. Each workspace folder is mode 0700.

Conductor refuses a database (default or `databasePath`) or state home inside
the workspace, and refuses to register a workspace that contains its database.

The project's `.conductor/` folder still holds files written for the agent
(worktrees, the approach file). Conductor never trusts what it
finds there. A `record: true` command is run by Conductor under its own
recorder; a cast or manifest the agent leaves in the project is ignored.
Dogfood records, screenshots and recording bundles are the agent's own work
products: Conductor audits them, but they are never Conductor's evidence.

**Upgrading.** The first start of this version moves an existing
`<workspace>/.conductor/conductor.db`, `token` and `KILL` into the state folder.
The database is copied with `VACUUM INTO`, checked (`integrity_check` and row
counts), and only then removed from the project; a `state.migrated` audit row
records the move. If a daemon is still running from the old location, startup
stops with an error: stop that daemon first.

## HTTP API

`conductor daemon` binds 127.0.0.1 and requires `Authorization: Bearer <token>`.
The token is `http.token`, or `token` in the state folder (generated with mode 600).

Routes: `GET /health`, `GET /status`, `GET /sessions`, `GET /sessions/:id`,
`POST /sessions/:id/classify`, `POST /sessions/:id/promote`,
`POST /sessions/:id/detach`, `GET|POST /plans`, `GET /plans/:id`,
`POST /plans/:id/approve|pause|resume|submit`, `GET /steps`,
`POST /steps/:id/start|done|block|unblock`, `GET /approvals`,
`POST /approvals/:id/approve|deny`, `GET /budgets`, `GET /events`,
`GET /tasks`, `POST /stop`.

## Runtimes

- `opencode`: HTTP against the OpenCode V2 server. Uses `GET /api/session`,
  `POST /api/session/:id/prompt`, `POST /api/session/:id/interrupt`,
  `POST /api/session/:id/permission/:requestId/reply` and `GET /api/event`.
- `t3code`: T3 Code over its MCP endpoint. Only documented tools are used
  (`t3_thread_list`, `t3_thread_launch`, `t3_thread_wait`, `t3_thread_read`).
  Construct `T3CodeAdapter` with an MCP client in a host that provides one.
- `generic-http`: a stub contract for future runtimes.

## T3 Code remote (MCP over OAuth)

The T3 MCP endpoint authenticates with OAuth, not a plain bearer token.
Conductor implements the full flow: protected resource metadata discovery,
authorization server metadata, dynamic client registration, PKCE with a
loopback callback, token storage at `~/.conductor/oauth/<hash>.json` (mode 600)
and refresh.

```sh
conductor t3 login --url http://127.0.0.1:3773/mcp
conductor t3 status --url http://127.0.0.1:3773/mcp
conductor t3 tools --url http://127.0.0.1:3773/mcp
```

Then point the runtime at the same URL and select the MCP transport:

```json
{ "runtime": { "id": "t3code", "t3code": { "enabled": true, "transport": "mcp", "mcpUrl": "http://127.0.0.1:3773/mcp" } } }
```

### Transport decision

T3 is reached over the CLI by default. Conductor's config records this as
`"transport": "cli"`; the MCP-over-HTTP client (`mcpUrl`) is an opt-in
alternative, and the browser reauthorization flow only runs on that transport.
An explicit `"transport": "mcp"` without `mcpUrl` is a configuration error, not
a silent fallback. Without an explicit `transport`, `mcpUrl` selects MCP and its
absence selects the CLI.

Both paths are live: the CLI adapter runs `t3` locally, and the MCP adapter is
exercised by `test/transport.test.ts` against a real HTTP round trip
(initialize, tools/list, tools/call).

`login` opens (or prints) the authorization URL. Nothing is granted until you
approve it in the browser. The T3 consent page asks for a sign-in code (mint one
with `t3 auth pairing create`) and an access level; Conductor needs at least
Auto to start and message threads, and Read only is not enough. If the server
has no registration endpoint, a pre-registered client id is required.

The adapter uses the documented T3 tools `t3_thread_list`, `t3_thread_read`,
`t3_thread_launch`, `t3_thread_send`, `t3_thread_wait`, `t3_thread_interrupt` and
`t3_pending_request`. Permission approvals cannot be answered through MCP; a
denial has to happen in the T3 Code app.

## Integrations

| Integration | Reads | Writes |
| --- | --- | --- |
| linear | Issues and comments | Plan and PR links when enabled |
| sentry | New and regressed issues with context | None |
| slack | Messages when task creation is enabled | Notifications and approvals |
| notion | Pages and database rows | Only when `writeEnabled` |
| github | Issues and pull requests | Optional comments |

Every external item is normalized and deduplicated by a stable key, so one
external event creates at most one task.

## Multiple runtimes

A step may name a runtime with `"runtime": "<adapter id>"`, for example `"opencode"` or `"t3code"`. Conductor resolves the adapter from its runtime registry and dispatches into that runtime's session in the same workspace. Without the field, the plan session's runtime is used. An unknown runtime, or a runtime with no attached session in the workspace, blocks the step with a reason instead of failing silently.

```json
{ "key": "review", "title": "Review the diff", "description": "...", "runtime": "t3code" }
```

## Continuation

Conductor keeps working inside one chat. `continuation` controls when a prompt is a
handoff that rehydrates context:

```json
{ "continuation": { "enabled": true, "warmWindowMs": 600000, "maxHandoffs": 20 } }
```

A handoff is used for the first prompt in a chat, after the warm window, and after a
reattach. It includes the plan ledger, completed step summaries, artifacts, the next
step and the verification command. `daemon.staleRunMs` (default 15 minutes) controls
when a running run is checked against the runtime for liveness.

## Recovery

Leases have a TTL (60 seconds by default). After a crash, restart and run
`conductor daemon` (which recovers on startup) or `conductor tick`. Runs that
were `running` become `uncertain` and are only resolved by runtime evidence.
A new daemon cannot drive a session until the old lease expires.
