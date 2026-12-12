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

## Gate files versus proof metadata

- A gate file is one whose change can alter what a proof means: the schema
  (`src/shared/db.ts`, `truth-migrations.ts`), the rulebook and its checker
  (`src/capabilities/enforcement`), the gate scripts and the TypeScript config.
  Changing one without declaring it makes earlier steps stale, because they are
  re-proved against today's gate.
- Conductor's own gate is the check every project gets (`conductor check .`)
  and the formatter. A rule that should hold here goes into the rulebook, with
  a bad and a good example, and then holds everywhere. There is no second set.
- A rule needs a reason a reader would accept. A number (files in a folder,
  lines in a file), a list of allowed words, or what changed together in the
  history is no reason, so none of them is a rule.
- A change to a gate file names it in the commit's `Conductor-Gate-Work:`
  trailer. `validateGateChanges` checks this before the commit exists, so the
  declaration cannot be forgotten and discovered as a stale plan later.
- A stale step is not a dead end: once the cause is gone, the reconciler
  re-proves it and records `step.reproven`. A plan blocked only by drift
  resumes to active; a failed final gate stays blocked for a human.
