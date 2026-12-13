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

These are all the settings there are. A name that is not on this list is an
error that names it, so a removed or mistyped setting never looks as if it
worked. How strict Conductor is, its timings and its limits are fixed in
`src/shared/fixed-behaviour.ts`, each with its reason.

| Setting                                      | What you choose                                           |
| -------------------------------------------- | --------------------------------------------------------- |
| `runtime.opencode`                           | the OpenCode program, the model and its service           |
| `models.roles`, `models.prices`              | which models plan, execute and review, and what they cost |
| `budgets.workspace`, `.plan`, `.day`         | how many tokens, minutes and attempts may be spent        |
| `notifications`                              | the sound, and where messages go                          |
| `integrations`                               | Linear, Sentry, Slack, Notion and GitHub                  |
| `http.port`, `http.token`                    | the status page                                           |
| `logging.level`, `logging.file`              | how much is logged, and where                             |
| `metrics`                                    | an address that receives numbers                          |
| `workspaceRoot`, `databasePath`, `databases` | where the project and the database are                    |

Environment: `CONDUCTOR_DATABASE`, `CONDUCTOR_WORKSPACE`, `CONDUCTOR_HTTP_PORT`,
`CONDUCTOR_HTTP_TOKEN`, `CONDUCTOR_LOG_LEVEL`, `CONDUCTOR_KILL`.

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

`conductor run` without an idea finishes what is open. In a project Conductor did not
write it then rewrites the old code to its own rules, in small merges, until
`conductor check` finds nothing. The daemon does the same whenever no order is open.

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

| What                                    | Where                                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| Database                                | `<state>/workspaces/<name>-<hash>/conductor.db` (unless `databasePath` is set) |
| Owner settings (models, tokens)         | `<state>/settings.json`, written by Conductor's own commands                   |
| HTTP token                              | `<state>/workspaces/<name>-<hash>/token`                                       |
| Kill switch                             | `<state>/workspaces/<name>-<hash>/KILL`                                        |
| Daemon lock                             | `<state>/workspaces/<name>-<hash>/daemon.lock`                                 |
| Recorded step commands (`record: true`) | `<state>/workspaces/<name>-<hash>/evidence/steps/<step>/<run>/`                |
| Final-gate evidence and plan videos     | `<state>/workspaces/<name>-<hash>/evidence/plans`, `videos`                    |
| Failure frames                          | `<state>/workspaces/<name>-<hash>/frames/<step>/`                              |

`<state>` is `CONDUCTOR_STATE_HOME` when set, else
`~/Library/Application Support/Conductor` on macOS and
`$XDG_STATE_HOME/conductor` (default `~/.local/state/conductor`) elsewhere.
`<hash>` is the first 16 hex characters of the SHA-256 of the workspace's real
path. Each workspace folder is mode 0700.

Conductor refuses a database (default or `databasePath`) or state home inside
the workspace, and refuses to register a workspace that contains its database.

Nothing is put in the project either. The agent works in a copy of it, a git
worktree at `~/.local/state/conductor/worktrees/<name>-<hash>/<plan>/<run>`
(`$CONDUCTOR_STATE_HOME/worktrees/…` when that is set), and only finished,
checked work reaches the project, as commits. A link next to the copies lets
them use the project's installed packages, read only. The files the agent
writes for Conductor (research, screenshots) are in `.conductor/`
inside that copy, are never committed, and Conductor never trusts them. A `record: true` command is run by Conductor under its own
recorder; a cast or manifest the agent leaves in the project is ignored.
Dogfood records, screenshots and recording bundles are the agent's own work
products: Conductor audits them, but they are never Conductor's evidence.

**Upgrading.** The first start of this version moves an existing
`<workspace>/.conductor/conductor.db`, `token` and `KILL` into the state folder.
The database is copied with `VACUUM INTO`, checked (`integrity_check` and row
counts), and only then removed from the project; a `state.migrated` audit row
records the move. If a daemon is still running from the old location, startup
stops with an error: stop that daemon first. Worktrees that older versions kept
in `<workspace>/.conductor/worktrees` are finished there, and the folder is
removed once nothing is left in it.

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

Conductor starts OpenCode itself, one program per prompt, in a sandbox. See the
[README](../../README.md#runtime) for the settings.

## Integrations

| Integration | Reads                                  | Writes                         |
| ----------- | -------------------------------------- | ------------------------------ |
| linear      | Issues and comments                    | Plan and PR links when enabled |
| sentry      | New and regressed issues with context  | None                           |
| slack       | Messages when task creation is enabled | Notifications and approvals    |
| notion      | Pages and database rows                | Only when `writeEnabled`       |
| github      | Issues and pull requests               | Optional comments              |

Every external item is normalized and deduplicated by a stable key, so one
external event creates at most one task.

## Multiple runtimes

A step may name a runtime with `"runtime": "<adapter id>"`, for example `"opencode"`. Conductor resolves the adapter from its runtime registry and dispatches into that runtime's session in the same workspace. Without the field, the plan session's runtime is used. An unknown runtime, or a runtime with no attached session in the workspace, blocks the step with a reason instead of failing silently.

```json
{ "key": "review", "title": "Review the diff", "description": "...", "runtime": "opencode" }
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

## What Conductor sets up in a project

Before an agent starts a step, and again before its work is checked, Conductor
writes `tsconfig.json`, `"type": "module"` and the `#src/*` and `#test/*`
imports of `package.json`, the usual lines of `.gitignore`, and formats the
changed files. The rest of `package.json` is the project's. The check reads no
setting of the project, and a script of `package.json` never counts as proof.

When every step is done, Conductor runs `bun test` itself on a fresh copy of the
finished commit. Failing tests go back to the agent, and so does a project
without a test that ran.
