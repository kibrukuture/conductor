# Conductor

Conductor is a durable orchestration engine that sits beside a coding agent runtime. It owns long-running plans, drives them step by step, verifies each step and reacts to external events across many sessions and workspaces.

## Commands

- `bun test` - the whole suite
- `bunx tsc --noEmit` - typecheck
- `bun run lint` - format check (`bun run format` fixes)
- `bun run bench/mutation.ts` - does the suite catch regressions
- `conductor status` / `conductor daemon` / `conductor mcp` - the running surfaces

## Layout

- `src/` the engine, one capability per module; `bin/conductor.ts` is the CLI entry
- `test/` tests next to the capability they test
- `bench/` runnable harnesses and benchmarks
- `docs/conductor/` how it works; `deploy/` service units

## Rules

- `bun run lint:conductor-check` is the one rulebook, the same for this repository and every project. It names the file, the line and what to do.
- No `any`. `unknown` only at a boundary, narrowed immediately.
- Every state transition is a guarded SQL update. Every external effect is idempotent by a stable key.
- Acceptance must run something real, never a grep.
