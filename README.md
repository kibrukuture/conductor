# Conductor

Created by [Kibru Kuture](https://github.com/kibrukuture).

Conductor is a generalized orchestration service that sits beside a coding agent
runtime. It owns long-running plans, drives them step by step, reacts to external
events, and stops when the plan is done. It works across many sessions and
workspaces, not one chat.

Conductor starts the coding agent itself: OpenCode, one program per prompt, in a
macOS sandbox. The agent can reach its own worktree and the web, and nothing else
of yours. The project's own tests and installs run in the same sandbox.

## Status

Milestones M0 through M9 are implemented in this repository: schema and state
machines, the sandboxed OpenCode runtime, the event loop with leases and recovery, the
prompt composer and verification/repair loop, the session policy classifier, the
MCP server and CLI, the Linear adapter, the Sentry/Slack/Notion/GitHub adapters,
and the end-to-end and chaos tests.

## Quickstart

```sh
bun install
bun test          # 308 tests
bun run bench     # 20-case benchmark of the whole pipeline
bun run demo      # three-step plan with one repaired step
bun run typecheck
bun run lint
```

Conductor needs no setup: its rules are built in. Your few choices (which agent
and model run) are made with commands such as `conductor models set`, and
Conductor keeps them in its own state folder. A `conductor.json` in a project is
never read. This repo's [conductor.json](conductor.json) is only an example of
the settings shape.

## The chat

`conduct` (or `conductor`) without arguments opens the chat, in any folder. Inside a
git project it works on that project; in your home folder it works in
`~/conductor-projects`. `conduct help` lists every command.

It is a general agent: ask anything, have something looked up, or give it a small
job with your files. Answers appear while they are written; Esc stops one, and you
can write the next message meanwhile. Software is never written by that agent: a
clear request to build or change something becomes an order, which is planned,
built step by step, checked and merged. Name a place ("on my desktop", "in my shop
project") and the order is built there, with the chat going along. Closing the chat
stops nothing.

Conductor decides what the agent may touch. It reads the project it is in. Another
folder opens only when your own words name it, never because a web page or a file
says so; private folders and files with keys stay closed. A folder it may change is
copied first, and the copy is kept for 7 days. Projects in it stay closed for
writing: their code changes only through orders.

- Paste a picture with Ctrl+V, drop files on the window, or name a file with `@`.
  They are handed to the model with the order.
- Drag over text to copy it; a double click takes a word, a triple click the line.
  `/copy` copies the last answer.
- `/model` tries a model before using it. `/diff` shows every change next to what
  Conductor's own rules say about it. `/stop`, `/resume`, `/cancel` and
  `/undo` do what they say.
- `conductor update` brings Conductor itself to the latest version.

## Watch it work

`conductor run "<idea>"` draws the work as a line: it leaves at your order, stops
at every step and ends at the merge. Work that a check sent back leaves the line
on a loop and joins it again. `conductor status` shows the same from another
terminal. Uncommitted changes on your main branch are committed first, secrets
left out. In a pipe or a file both print plain text; technical logs go to
`conductor.log` in the state folder.

Run the CLI:

```sh
bun run bin/conductor.ts status
bun run bin/conductor.ts classify "Check Sentry for new errors and fix them"
bun run bin/conductor.ts mcp        # MCP server over stdio
bun run bin/conductor.ts daemon     # HTTP API + scheduler loop
```

## Layout

| Path                  | Contents                                                         |
| --------------------- | ---------------------------------------------------------------- |
| `src/db.ts`           | SQLite schema, migrations, transactions                          |
| `src/domain.ts`       | State machines and persistence for every entity                  |
| `src/classifier.ts`   | Explainable session policy classifier                            |
| `src/runtime.ts`      | Runtime adapter interface, fake, the sandboxed OpenCode program  |
| `src/service.ts`      | Conductor service: attachment, plans, events, dispatch, recovery |
| `src/scheduler` logic | `dispatchStep`, `tick`, leases and recovery in `src/service.ts`  |
| `src/prompt.ts`       | Token-budgeted prompt composer with secret redaction             |
| `src/verify.ts`       | Acceptance runner (command, file, model) and retryability        |
| `src/integrations.ts` | Linear, Sentry, Slack, Notion, GitHub adapters                   |
| `src/mcp.ts`          | MCP server and the 19 Conductor tools                            |
| `src/http.ts`         | Local HTTP API                                                   |
| `src/cli.ts`          | CLI commands and `doctor`                                        |
| `src/daemon.ts`       | Tick loop                                                        |
| `bin/conductor.ts`    | Executable entry point                                           |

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

Plans are never waiting for approval: a submitted plan starts at once.

## Safety defaults

- Binds to 127.0.0.1 and requires a bearer token (`token` in the state folder, mode 600).
- No push to the default branch, no force push, no branch deletion.
- Merge and destructive actions require human approval.
- Secrets are redacted from prompts and never stored in SQLite.
- The kill switch is `KILL` in the state folder, or `CONDUCTOR_KILL=1`.
- All state Conductor trusts (database, token, kill switch, daemon lock, final-gate evidence) lives in its state folder, outside every project it drives. See [Where Conductor keeps its state](docs/conductor/01-usage.md#where-conductor-keeps-its-state).

## Runtime

There is one way to run an agent. Set it in Conductor's own settings:

```json
{
  "runtime": {
    "id": "opencode",
    "opencode": {
      "bin": "opencode",
      "model": "local/my-model",
      "provider": {
        "id": "local",
        "baseUrl": "http://127.0.0.1:8787/v1",
        "contextLimit": 200000,
        "outputLimit": 32000
      }
    }
  }
}
```

`baseUrl` is an OpenAI-compatible endpoint that holds its own key, such as a
local proxy. Conductor never stores a model key. `bun run proof:sandbox` tries
every closed door from inside the sandbox.

## Model configuration over MCP

Models, roles and reasoning variants are changed through MCP or
`conductor models set`, which save to Conductor's own config file:

- `conductor_models_catalog` lists the models OpenCode offers, with labels, context and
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

The integration adapters are tested with mocked APIs. Tests drive a stand-in
agent program; live runs use the real one. Everything else runs against real
SQLite and a real HTTP server.
