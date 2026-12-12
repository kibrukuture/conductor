---

name: typescript-strict
description: Writing or reviewing TypeScript in this repo. Use when adding types, touching tsconfig, handling external data, or when any/unknown appears.
---

# TypeScript strict

- `strict` is on. Never write `any`. If a type is genuinely unknown, use `unknown` and narrow it in the same function.
- Validate external input at the boundary (HTTP body, MCP args, webhook payload, JSON file) before it becomes a domain type. After that, trust the type.
- Prefer discriminated unions:

```ts
type Result = { ok: true; value: Run } | { ok: false; reason: string };
```

- End every exhaustive switch with `assertNever(value)`.
- Optional fields are a smell when they encode a state. Use a union instead.
- Use `readonly` for data that should not change, and return copies from public APIs.
- Brand ids that could be confused: `type PlanId = string & { readonly kind: "PlanId" }`.
- No non-null assertions in new code. If you need one, explain why in a comment.
- Tests are typed too: no `as any` to reach into an object.
