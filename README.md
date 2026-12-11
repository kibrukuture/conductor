# Conductor

Conductor is a generalized orchestration service that sits beside a coding agent
runtime. It owns long-running plans, drives them step by step, reacts to external
events, and stops when the plan is done. It works across many sessions and
workspaces, not one chat.

Primary runtime: OpenCode V2 over its HTTP API. Secondary runtime: T3 Code over
its MCP endpoint (feature-flagged). The core does not depend on either.

## Reconnect after a T3 Code update (copy this)

If T3 Code updates and the Conductor tools disappear, **nothing is lost**. The engine, its databases and its plans live outside T3, in this workspace. Paste this to the agent:

> Find Conductor in this workspace (`bin/conductor.ts`) and reconnect it to T3 Code:
> 1. Prove the engine works: `conductor status` (or `bun run bin/conductor.ts status`). It must print the workspace root and `killed: false`.
> 2. Register its MCP server with `t3_mcp_server_update`:
>    - name: `conductor`
>    - command: `bun`
>    - args: `["run", "<workspace>/bin/conductor.ts", "mcp"]`
>    - env: `CONDUCTOR_WORKSPACE=<workspace>` (the database is found in Conductor's state folder; a `CONDUCTOR_DATABASE` inside the workspace is refused, except the old default `<workspace>/.conductor/conductor.db`, which is migrated)
> 3. Verify: call `conductor_status`. It must return the workspace root and `killed: false`.
>
> `<workspace>` is the directory containing this README. Do not touch the database or the plans.

If the tools do not appear right away, start a new T3 session: MCP tools load at session start.

## Status

Milestones M0 through M9 are implemented in this repository: schema and state
machines, the OpenCode adapter, the event loop with leases and recovery, the
prompt composer and verification/repair loop, the session policy classifier, the
MCP server and CLI, the Linear adapter, the Sentry/Slack/Notion/GitHub adapters,
the T3 Code adapter, and the end-to-end and chaos tests.

## Quickstart

```sh
bun install
bun test          # 308 tests
bun run bench     # 20-case benchmark of the whole pipeline
bun run demo      # three-step plan with one repaired step
bun run demo:t3   # live: Conductor drives a real T3 Code thread via the CLI
bun run demo:t3mcp # live: same over the authenticated T3 MCP endpoint
bun run typecheck
bun run lint
```

Conductor's config lives in its state folder, never in the project
(`conductor config path` prints where). A `conductor.json` in a project is
ignored; `conductor config import <file>` copies one in on your say-so. This
repo's [conductor.json](conductor.json) is an example that points the runtime at
the local T3 MCP endpoint with full access, auto-accepts plans, and keeps
`permissionMode: safe` so only irreversible actions reach you.

`demo:t3` and `demo:t3mcp` need a running T3 Code server and an authenticated
provider on this machine (`demo:t3mcp` also needs `conductor t3 login`). They
inject prompts into real chats, await each turn, verify the files the agent
wrote, and dispatch the next step themselves. They cost real agent turns.

Run the CLI:

```sh
bun run bin/conductor.ts status
bun run bin/conductor.ts classify "Check Sentry for new errors and fix them"
bun run bin/conductor.ts mcp        # MCP server over stdio
bun run bin/conductor.ts daemon     # HTTP API + scheduler loop
```

## Layout

| Path | Contents |
| --- | --- |
| `src/db.ts` | SQLite schema, migrations, transactions |
| `src/domain.ts` | State machines and persistence for every entity |
| `src/classifier.ts` | Explainable session policy classifier |
| `src/runtime.ts` | Runtime adapter interface, fake, OpenCode, T3 Code, generic HTTP |
| `src/service.ts` | Conductor service: attachment, plans, events, dispatch, recovery |
| `src/scheduler` logic | `dispatchStep`, `tick`, leases and recovery in `src/service.ts` |
| `src/prompt.ts` | Token-budgeted prompt composer with secret redaction |
| `src/verify.ts` | Acceptance runner (command, file, model) and retryability |
| `src/integrations.ts` | Linear, Sentry, Slack, Notion, GitHub adapters |
| `src/mcp.ts` | MCP server and the 19 Conductor tools |
| `src/http.ts` | Local HTTP API |
| `src/cli.ts` | CLI commands and `doctor` |
| `src/daemon.ts` | Tick loop |
| `bin/conductor.ts` | Executable entry point |

## Documentation

- [Design](docs/conductor/00-design.md): architecture, schema, state machines,
  classifier, event model, risky parts, assumptions.
- [Usage](docs/conductor/01-usage.md): configuration, CLI, MCP tools, HTTP API,
  runtime and integration setup.

## One chat, continuous work

Conductor drives a plan inside one session. When a turn ends, the next step's prompt
goes into the same chat, never a new one. Context is rehydrated when it may be lost:
the first prompt in a chat, after the warm window (`continuation.warmWindowMs`,
default 10 minutes), or after a reattach. A handoff prompt carries the authoritative
plan ledger, summaries of completed steps, artifacts, the next step and its
verification command, and the instruction to continue rather than restart. Handoffs
are capped per session (`continuation.maxHandoffs`).

If a turn dies without an event, the loop does not hang. A stale running run is
checked against the runtime: busy keeps it, idle marks it `uncertain` (never
succeeded), and the step is retried in the same chat. Uncertain runs are only
resolved with runtime evidence.

## Approvals without babysitting

`policy.permissionMode` decides how Conductor's own permission approvals resolve:

- `safe` (default): auto-approve bounded, reversible actions (file edits, tests,
  linters, local git), ask only for merges, deploys, secrets and privileged
  commands, and hard-deny default-branch pushes, force pushes, branch deletion
  and root deletes.
- `all`: approve everything except the hard denials.
- `ask`: surface every request.

`policy.autoAcceptPlans: true` removes the plan approval too. The T3 permission
prompts are a separate layer owned by T3: they are answered by the thread's
runtime mode (`runtime.t3code.runtimeMode`), not by Conductor, because T3's MCP
interface cannot approve permission requests.

## Safety defaults

- Binds to 127.0.0.1 and requires a bearer token (`token` in the state folder, mode 600).
- No push to the default branch, no force push, no branch deletion.
- Merge and destructive actions require human approval.
- Secrets are redacted from prompts and never stored in SQLite.
- The kill switch is `KILL` in the state folder, or `CONDUCTOR_KILL=1`.
- All state Conductor trusts (database, token, kill switch, daemon lock, final-gate evidence) lives in its state folder, outside every project it drives. See [Where Conductor keeps its state](docs/conductor/01-usage.md#where-conductor-keeps-its-state).

## Runtimes

- **T3 Code (local, verified live):** `T3CliAdapter` drives the running T3 server
  through the documented `t3 thread start|send|show|list` host scripting CLI.
  `bun run demo:t3` exercises it end to end.
- **T3 Code (MCP, verified against your server):** `T3CodeAdapter` uses
  `t3_thread_list`, `t3_thread_read`, `t3_thread_launch`, `t3_thread_send`,
  `t3_thread_wait`, `t3_thread_interrupt` and `t3_pending_request` over
  `McpHttpClient`, with OAuth (discovery, dynamic registration, PKCE, refresh)
  from `OAuthClient`. Run `conductor t3 login --url <mcp url>` once, then set
  `runtime.t3code.mcpUrl`.
- **OpenCode:** `OpenCodeAdapter` uses the documented HTTP routes and is tested
  against a mocked server, not a live OpenCode instance.

## Model configuration over MCP

Models, roles and reasoning variants are changed through MCP or
`conductor models set`, which save to Conductor's own config file:

- `conductor_models_catalog` lists the live T3 catalog with labels, context and
  variants.
- `conductor_models_validate` checks a reference and variant against that
  catalog.
- `conductor_models_set` validates, writes the config atomically and audits
  `models.changed`.
- `conductor_models_get` adds health and the resolved runtime model.

Example:

```json
{
  "name": "conductor_models_validate",
  "arguments": { "model": "opencode-go/deepseek-v4.1-flash", "variant": "high" }
}
```

See [docs/conductor/15-model-config.md](docs/conductor/15-model-config.md) for
the tool arguments and the approval flow.

## What is not wired to a live service here

The OpenCode adapter is tested against a mocked HTTP server, not a running
OpenCode instance. The remote T3 MCP transport is implemented and tested against
a mock OAuth and MCP server; discovery was also verified against the real local
T3 server, but a full login needs your browser consent. The integration adapters
are tested with mocked APIs. Everything else runs against
real SQLite, a real HTTP server, the real T3 server (for `demo:t3`), and the
deterministic fake runtime.
