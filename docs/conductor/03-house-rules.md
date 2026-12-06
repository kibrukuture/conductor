# House rules

How Conductor's code should look. These are enforced by review and, where possible, by lint.

## Structure

- Feature-first: a module owns one capability and exposes it from one file.
- `src/<capability>.ts` for libraries, `src/index.ts` as the public surface.
- Tests next to what they test: `test/<capability>.test.ts`.
- `docs/conductor/` for design, usage, roadmap, house rules.
- `bench/` for runnable harnesses, `deploy/` for service units, `skills/` for agent skills.
- A helper moves to a shared module only when a second consumer exists.

## Naming

- Files: kebab-case or one lowercase word (`session-loop`, `webhooks`).
- Types and interfaces: PascalCase with purpose (`PlanRow`, `AcceptanceCriterion`, `TickResult`).
- Functions and variables: camelCase. Constants: SCREAMING_SNAKE only for true constants.
- Database columns: snake_case. Runtime-facing JSON: camelCase.
- Errors: `ConductorError` with a code, never a bare `throw new Error`.
- Booleans read as predicates: `isKilled`, `hasApproach`, `canRetry`.

## Types

- `strict` on. No `any`. `unknown` only at a boundary, narrowed immediately.
- Discriminated unions over optional-field soup.
- Exhaustive switches end with an `assertNever`.
- Parse at the boundary, trust inside.
- Every external payload (HTTP, MCP, webhook) is validated before it becomes a domain object.
- Return typed results (`{ ok, reason }`), not magic values.

## State and IO

- Every transition is a guarded SQL update, never read-then-write without a `WHERE status = ...`.
- Every external effect is idempotent by a stable key.
- Never log secrets, prompt bodies or tokens. Log ids and hashes.
- Side effects go through the outbox.

## Testing

- One behavior per test, named after the behavior.
- Every bug fix gets a regression test.
- Property tests for state machines and dedupe.
- A live path is verified by a real command or a real process, not by a mock claiming it works.
