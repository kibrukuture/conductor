---

name: type-safety
description: Writing or reviewing TypeScript in Conductor, or fixing a failure from the strict type, assertion, schema or lint gates. Use when a change adds a type, a decoder, an assertion or touches an external boundary.
---

# Type safety

## Enforced by the gates

- `bun run lint:conductor-check` is the same check every project gets. It runs the compiler at its strictest (`noUncheckedIndexedAccess`: index access is `T | undefined`, handle it) and refuses `as` except `as const`, `any`, the non-null `!`, `z.any()`, an unchecked `any` from outside, a `switch` with a missing case, a promise nobody waits for, and relative imports.
- A suppression or a baseline key is not a fix.

## Boundaries

- Decode with `decode(schema, input)` from `#src/shared/schema.ts`; never assert JSON, tool arguments, HTTP, files or MCP replies.
- Reuse the decoders: `#src/runtime/payloads.ts`, `#src/app/mcp/args.ts`, `#src/agent/acceptance.ts`.
- SQLite rows go through `checkedRow(schema, …)` / `checkedRows(schema, …)` (`#src/shared/schema.ts`). Each table has one schema, in its capability's `domain/`; a query with its own columns gets its own schema.
- Stored JSON that decides something: `checkedJson(schema, text, fallback)`, which stops on a malformed value. JSON that is only shown: `jsonOr`. `parseJson` returns `unknown`.
- Config and environment go through `loadConfig`, which refuses a field of the wrong kind by name; no `process.env` casts.

## Narrowing without assertions

- `typeof`, `instanceof`, `in`, `Array.isArray`.
- Shared decoders, never `x is T`: `asRecord`, `recordList`, `oneOf`, `stringList`, `textList`, `unknownList`, `numberOf`.
- `assertNever` ends an exhaustive switch; the check requires every union member to be handled.
- There is no trust point: no `asserts x is T`, and no `read<T>(text): T` where only the caller picks `T`. Take a schema as a parameter instead.

## Conventions the gates do not enforce

- Discriminated unions for state, `readonly` data, branded ids in `#src/shared/ids.ts`.
- Tests are typed too: `mustExist` for a value that must exist, `decoded(schema)` for a JSON body, no `as any`.

## When a gate fails

- The finding names the file, the line and what to do: change the code, add no waiver.
- `CTS-ANY-LEAK` means an `any` came in; decode it where it enters.
- `CTS-OPEN-SWITCH` means the union grew; add the case.
