# Conductor

Conductor is a durable orchestration engine that sits beside a coding agent runtime. It owns long-running plans, drives them step by step, verifies each step and reacts to external events across many sessions and workspaces.

## Commands

- `bun test` - the whole suite
- `bunx tsc --noEmit` - typecheck
- `bunx biome check .` - lint and format check (`biome check --write .` fixes)
- `bun run bench/compaction.ts` - compaction fidelity benchmark
- `bun run bench/mutation.ts` - does the suite catch regressions
- `conductor status` / `conductor daemon` / `conductor mcp` - the running surfaces

## Layout

- `src/` the engine, one capability per module; `bin/conductor.ts` is the CLI entry
- `test/` tests next to the capability they test
- `bench/` runnable harnesses and benchmarks
- `docs/conductor/` design, research and plans
- `skills/` agent skills; `deploy/` service units

## Rules

- [docs/conductor/03-house-rules.md](docs/conductor/03-house-rules.md) is the source of truth for structure, naming, types and tests.
- No `any`. `unknown` only at a boundary, narrowed immediately.
- Every state transition is a guarded SQL update. Every external effect is idempotent by a stable key.
- Acceptance must run something real, never a grep.
- A skill in `skills/` loads when its description matches the task. Read it before acting.
