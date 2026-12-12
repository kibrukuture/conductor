---
name: type-safety
description: Writing or reviewing TypeScript in Conductor, or fixing a failure from the strict type, assertion, schema or lint gates. Use when a change adds a type, a decoder, an assertion or touches an external boundary.
---

# Type safety

## Enforced by the gates

- `bun run lint:assertions`: no `as` except `as const`, no angle-bracket assertion, no `any`, no non-null `!`. No baseline; one site fails the build.
- `bun run typecheck:strict` (`tsconfig.strict.json`): strict, `noUncheckedIndexedAccess` (index access is `T | undefined`, handle it), `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noImplicitReturns`, no unused locals or parameters.
- `bun run lint:strict`: assertions never, no non-null, no explicit `any`, no unsafe assignment/member/call/return/argument, exhaustive switches, relative imports banned in favour of `#src/...ts`.
- `bun run lint:schemas`: no `z.any()` or `z.unknown()`, and every exported schema has a `z.infer` type.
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
- `assertNever` ends an exhaustive switch; the lint rule requires every union member to be handled.
- There is no trust point: no `asserts x is T`, and no `read<T>(text): T` where only the caller picks `T`. Take a schema as a parameter instead.

## Conventions the gates do not enforce

- Discriminated unions for state, `readonly` data, branded ids in `#src/shared/ids.ts`.
- Tests are typed too: `mustExist` for a value that must exist, `decoded(schema)` for a JSON body, no `as any`.

## When a gate fails

- `assertion gate` names the file, line and rule: replace the site, add no waiver.
- `no-unsafe-*` means an `any` leaked in; fix the source, not the rule.
- `switch-exhaustiveness` means the union grew; add the case.
