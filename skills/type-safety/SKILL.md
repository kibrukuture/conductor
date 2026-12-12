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
- SQLite rows cross `row` / `rows` (`#src/shared/core.ts`) and the row decoders in `engine/row-decoders.ts`; do not index raw `unknown`.
- `JSON.parse` stays `unknown`: use `recordOf`, `parseJson` or a schema.
- Config and environment go through `loadConfig`; no `process.env` casts.

## Narrowing without assertions

- `typeof`, `instanceof`, `in`, `Array.isArray`.
- Shared decoders, never `x is T`: `asRecord`, `recordList`, `oneOf`, `stringList`, `textList`, `unknownList`, `numberOf`.
- `assertNever` ends an exhaustive switch; the lint rule requires every union member to be handled.
- `assertType<T>` is the one documented trust point for data already validated by its producer. Prefer a decoder.

## Conventions the gates do not enforce

- Discriminated unions for state, `readonly` data, branded ids in `#src/shared/ids.ts`.
- Tests are typed too: `mustExist` for a value that must exist, `decoded(schema)` for a JSON body, no `as any`.

## When a gate fails

- `assertion gate` names the file, line and rule: replace the site, add no waiver.
- `no-unsafe-*` means an `any` leaked in; fix the source, not the rule.
- `switch-exhaustiveness` means the union grew; add the case.
