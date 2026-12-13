# Conductor

Created by [Kibru Kuture](https://github.com/kibrukuture).

Conductor is a generalized orchestration service that sits beside a coding agent
runtime. It owns long-running plans, drives them step by step, reacts to external
events, and stops when the plan is done. It works across many sessions and
workspaces, not one chat.

Conductor starts the coding agent itself: OpenCode, one program per prompt, in a
macOS sandbox. The agent can reach its own worktree and the web, and nothing else
of yours. The project's own tests and installs run in the same sandbox.

## Quickstart

```sh
bun install
bun test
bun run bench     # 20-case benchmark of the whole pipeline
bun run demo      # three-step plan with one repaired step
bun run typecheck
bun run lint
```

Conductor needs no setup: its rules are built in. Your few choices (which agent
and model run) are made with commands such as `conductor models set`, and
Conductor keeps them in its own state folder. A `conductor.json` in a project is
never read.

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
- `/tools` opens the toolbox, see below.
- Start Conductor with these commands, not with `bun bin/conductor.ts`: Bun would then
  run the `bunfig.toml` and read the `.env` of the folder you are in.
- `conductor update` brings Conductor itself to the latest version.

## The toolbox

To the right of the chat stands the toolbox: the agent's built-in tools and the
services you connected, such as GitHub, Slack or your mail. A service that is in use
shows what it does. `/tools` opens it (in a narrow window that is the only way to see it):

- `a`, or simply pasting, adds a service: an address, a command like
  `npx -y @playwright/mcp`, or the JSON from the service's page. Everything that
  speaks the Model Context Protocol works.
- `c` copies the services you use in OpenCode. They are copies: what you change
  there later changes nothing here.
- Enter on a service that says "sign in" opens its own page in your browser.
- Space switches a service off or on, and `x` twice removes it with its key.

`conductor tools` does the same without the chat.

What only looks runs by itself. What sends, changes or buys something is shown to you
first, with everything it would send; you can say yes once, for good for that tool, or
for the whole service.

Keys and sign-ins are kept in the keychain of this computer and in no file. The agent
never gets one: it asks Conductor for a tool, and Conductor uses it. A service's program
starts when it is used and ends after five quiet minutes. Only the chat has the toolbox;
agents that build software work without it.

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

## Documentation

- [Usage](docs/conductor/01-usage.md): settings, commands, MCP tools, HTTP API.
- [The check](docs/conductor/24-conductor-check.md): the rules every project is held to.
- [The finish](docs/conductor/finish-phase.md): from the last step to the merge.
- [The steward](docs/conductor/steward.md): which plan runs next.
- [Models](docs/conductor/15-model-config.md) and [idempotency](docs/conductor/05-idempotency.md).

## Safety defaults

- Binds to 127.0.0.1 and requires a bearer token (`token` in the state folder, mode 600).
- No push to the default branch, no force push, no branch deletion.
- No question to a person ever holds up the work: a plan starts, is checked and merges by itself.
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
