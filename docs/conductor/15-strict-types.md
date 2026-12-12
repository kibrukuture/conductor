# Strict TypeScript: the subset, the gate, and how Conductor enforces it

Research done 2026-12-07 against primary sources: the TypeScript tsconfig reference,
typescript-eslint rule docs, the ESLint CLI and suppressions docs, Oxc's linter docs, and
the `@tsconfig/strictest` base. Every number labelled measured was produced by running the
command on this repo in this session.

## Verdict

The compiler alone cannot ban `as`, `!`, `any`, `enum`, `namespace` or default exports.
TypeScript has no flag for "no assertions", and that is the whole reason the current code
has 298 of them. A lint gate is mandatory, and it has to be installed as an acceptance
criterion the engine adds itself, not as a line in a plan.

Recommended stack, in one line: `tsc --noEmit` with the strictest flags for types,
ESLint with typescript-eslint for the banned syntax, ESLint bulk suppressions as the
ratchet, and Conductor appends both commands to every step and protects the config from
the agent being gated.

## What the research found

### The compiler can enforce a subset, not a style

`--erasableSyntaxOnly` (TypeScript 5.8, still present in the TS 7 reference) errors on
every TypeScript construct that has runtime semantics, which is exactly the "subset" this
project wants:

- `enum` declarations
- `namespace` and `module` with runtime code
- parameter properties (`constructor(public x: number)`)
- `import =` and `export =`
- `<prefix>` style assertions

The TypeScript docs recommend pairing it with `--verbatimModuleSyntax`, which this repo
already sets. The same limitations apply to `ts-blank-space` and Node's Amaro, so a file
that passes this flag is guaranteed to run under Bun's native type stripping.

No compiler flag bans `as`, `!`, `any`, default exports, or `@ts-ignore`. Those need a
linter. Verified against the tsconfig option list.

### The strictest compiler base is `@tsconfig/strictest`

Its flags, read from the package:

```
strict, allowUnusedLabels: false, allowUnreachableCode: false,
exactOptionalPropertyTypes: true, noFallthroughCasesInSwitch: true,
noImplicitOverride: true, noImplicitReturns: true,
noPropertyAccessFromIndexSignature: true, noUncheckedIndexedAccess: true,
noUnusedLocals: true, noUnusedParameters: true, isolatedModules: true
```

This repo already has `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`,
`noFallthroughCasesInSwitch`, `verbatimModuleSyntax`, `moduleDetection: force`, `noEmit`.
It is missing `exactOptionalPropertyTypes`, `noImplicitReturns`,
`noPropertyAccessFromIndexSignature`, `noUnusedLocals`, `noUnusedParameters`,
`allowUnreachableCode`, `allowUnusedLabels`, `erasableSyntaxOnly`,
`noUncheckedSideEffectImports`.

### The lint rules that ban the actual cancer

Verified in the typescript-eslint rule index and Oxc's rule pages:

| Bad construct | Rule | Tool support |
|---|---|---|
| `x as T`, `<T>x` | `@typescript-eslint/consistent-type-assertions` with `assertionStyle: "never"` | ESLint and Oxlint (v1.44.0+) |
| `x!` | `@typescript-eslint/no-non-null-assertion` | ESLint and Oxlint |
| `any` | `@typescript-eslint/no-explicit-any` plus the `no-unsafe-*` family | ESLint, Oxlint |
| `{}`, `Object`, `Function`, `any` in annotations | `@typescript-eslint/no-restricted-types` | ESLint, Oxlint |
| `enum` | `--erasableSyntaxOnly`, plus `no-restricted-syntax` on `TSEnumDeclaration` | tsc |
| `namespace`, `declare module` | `@typescript-eslint/no-namespace` | ESLint, Oxlint |
| parameter properties | `--erasableSyntaxOnly`, plus `@typescript-eslint/parameter-properties` | tsc |
| default export | `import/no-default-export` | ESLint and Oxlint (`import` plugin) |
| non-exhaustive switch | `@typescript-eslint/switch-exhaustiveness-check` | ESLint, Oxlint (type-aware) |
| `@ts-ignore` | `@typescript-eslint/ban-ts-comment` | ESLint, Oxlint |
| implicit truthiness | `@typescript-eslint/strict-boolean-expressions` | ESLint, Oxlint |
| missing return types on exports | `@typescript-eslint/explicit-module-boundary-types` | ESLint, Oxlint |
| floating promises | `@typescript-eslint/no-floating-promises` | ESLint, Oxlint (type-aware) |

`consistent-type-assertions: never` explicitly still permits `as const`, and its own docs
recommend `satisfies` as the replacement. That is the rule that removes the 298.

### Oxlint is a real alternative, not a toy

Oxlint's type-aware mode runs through `tsgolint` (Go port of TypeScript 7.0) or `tsrs`
(Rust port of 7.1), supports 60 of the 62 type-aware typescript-eslint rules, and can also
report full type errors with `--type-check`. It is much faster than ESLint.

It does not offer a bulk-suppression file like ESLint's, which matters here, see the
ratchet.

### ESLint has the ratchet built in

ESLint's bulk suppressions, verified in the docs:

- enable a rule as `"error"`, then `eslint --fix --suppress-all`
- it writes `eslint-suppressions.json`, commit it
- new violations of the same rule still fail
- when a suppressed violation is fixed, ESLint exits non-zero until
  `--prune-suppressions` removes the stale entry

That last property is what makes it a ratchet rather than a permanent excuse: the
baseline can only shrink, and leaving it stale is itself a failure.

## The subset we adopt

Keep, because it is erased or checked with no runtime surprise:

- type aliases, interfaces, unions, intersections, literal types
- generics, constrained generics, inference
- `satisfies`, `as const`
- predicates TypeScript infers by itself; a hand-written `x is T` or `asserts x is T` is rejected (`CTS-PREDICATE`), and so is a type parameter no parameter uses (`CTS-RETURN-GENERIC`)
- `readonly`, `Readonly<T>`, readonly arrays
- template literal types, mapped and conditional types used sparingly
- `unknown` at boundaries, narrowed immediately

Ban, with the reason:

| Banned | Why |
|---|---|
| `as` and `<T>` assertions | Overrides the checker. The single biggest source of lies in this repo. |
| `!` non-null assertion | Same, and `noUncheckedIndexedAccess` already forces the check. |
| `any` | Infects every expression it touches. |
| `enum` | Runtime semantics, breaks type stripping, produces reverse mappings. |
| `namespace`, `module`, `declare module` outside a hand-reviewed shim | Runtime semantics and a second module system. |
| parameter properties | Runtime emit, breaks stripping. |
| `import =`, `export =` | Not ESM, breaks stripping. |
| default exports | Renaming fragility and worse auto-import. |
| `@ts-ignore` | Silences without a trace. |
| `@ts-expect-error` | Allowed only with a message and a linked issue, counted by the gate. |
| `null` in domain types | Storage and JSON may use `null`; domain types use `undefined` or a union. Enforced by a boundary override, not a global ban. |

The `null` line is a deliberate limitation. A global `no-null` rule fights SQLite, JSON and
every third-party API, and the resulting noise teaches people to suppress the gate. Ban it
in domain types only.

## The gate

Two commands, both appended by the engine, not written by the plan author:

```
bun run typecheck:strict    # tsc --noEmit -p tsconfig.strict.json
bun run lint:strict         # eslint . --max-warnings 0 --no-inline-config --format json
```

`package.json` scripts:

```
"typecheck:strict": "tsc --noEmit -p tsconfig.strict.json",
"lint:strict": "eslint . --max-warnings=0 --no-inline-config --format json"
```

`tsconfig.strict.json` extends the current config and adds the strictest base plus
`erasableSyntaxOnly`, `noUncheckedSideEffectImports`, `allowUnreachableCode: false`,
`allowUnusedLabels: false`, `exactOptionalPropertyTypes`, `noImplicitReturns`,
`noPropertyAccessFromIndexSignature`, `noUnusedLocals`, `noUnusedParameters`.

Exit code is the only pass signal. The JSON is parsed only to build the repair prompt.

## The ratchet, because zero tolerance today is impossible

Measured on this tree:

| Measure | Count |
|---|---|
| Errors under the full strict flag set | 571 |
| `as` expressions (raw) | 308 |
| of which `as const` | 10 |
| `!` non-null assertions | 76 |
| explicit `any` | 7 |
| `enum`, `namespace`, default exports | 0 |

A zero-tolerance gate switched on today fails every step before the agent writes a line.
The ratchet is not a compromise, it is the only way the gate survives contact with the
codebase.

- Lint ratchet: enable every rule at `error`, run `eslint --suppress-all` once, commit
  `eslint-suppressions.json`. From then on new violations fail, and fixed ones must be
  pruned or the build stays red.
- Compiler ratchet: tsc has no suppression file, so flags are staged. Add a flag, fix all
  its errors in that step, commit, add the next. Never enable a flag the tree fails.
- `--no-inline-config` removes `eslint-disable` entirely. The suppressions file is the only
  escape hatch, and it is reviewed and monotonically shrinking.
- Zero mode is reached when `eslint-suppressions.json` is `{}` and every strict flag is on.
  The gate records the counts in an artifact so the trend is visible, not asserted.

## Conductor integration

### Config

```json
"policy": {
  "requireStrictTypes": true
},
"tuning": {
  "typeGate": {
    "typecheckCommand": "bun run typecheck:strict",
    "lintCommand": "bun run lint:strict",
    "mode": "ratchet",
    "maxReported": 40,
    "protectedPaths": [
      "tsconfig*.json",
      "eslint.config.*",
      "eslint-suppressions.json",
      "package.json",
      "bun.lock"
    ]
  }
}
```

### Engine behaviour

> **Status (PR-1):** the behaviour below is a design, not what the engine does.
> There is no `requireStrictTypes` policy, no per-step type gate, no protected-path
> diff and no `typegate.config_changed` audit. What runs today is the Conductor
> check in the final gate only; see [24-conductor-check.md](24-conductor-check.md).
> Per-step checks are PR-3, not yet implemented.

1. `createPlan` refuses a plan whose session has `requireStrictTypes` on and whose
   workspace lacks the two scripts. Fail at plan time, not at step time.
2. Dispatch appends two `command` criteria to every step, after the authored ones. The plan
   cannot opt out, and the criteria are visible in the step record.
3. A step that fails either command is retried with a `Type gate` prompt block: rule id,
   file, line, message, the sanctioned replacement, and an explicit "do not suppress, do
   not edit the config". Then the normal attempt budget, then blocked plus repair batch.
4. Before a step can pass, the engine diffs the step's touched files against
   `protectedPaths`. A change there is `policy_denied` unless the step carries an approval
   token, and it always writes a `typegate.config_changed` audit row with before and after
   hashes.
5. The gate runs from the engine's own command strings, in the workspace root, with the
   recorded `tsc --version` and `eslint --version` in the step artifact.

### Why this is the ironclad part

The agent being gated is also the agent that could weaken the gate. Four concrete bypasses
and their closures:

| Bypass | Closure |
|---|---|
| Add `// eslint-disable-next-line` | `--no-inline-config` makes it inert; `ban-ts-comment` covers `@ts-*` |
| Soften `tsconfig` or the lint config | protected paths plus a config diff check and approval |
| Add entries to `eslint-suppressions.json` | protected path; only pruning is allowed, growth fails the step |
| Write a passing verdict file | the gate is the process exit code Conductor runs itself, never a file the agent writes |

Without these four, the gate is decoration. This is the part most "strict mode" setups miss.

## Replacement cookbook, injected into the repair prompt

| Instead of | Write |
|---|---|
| `value as Foo` | `const value: Foo = ...`, or `value satisfies Foo` when you want the check without widening |
| `value as unknown as Foo` | a parser that returns `Foo` |
| `arr[0]!` | a guard (`if (first === undefined) throw ...`), or `arr.at(0)` with a check |
| `map.get(k)!` | a `mustGet` helper that throws a typed `ConductorError`, or restructure |
| `foo!.bar` | early return, optional chaining, or `assertDefined(foo)` |
| `JSON.parse(text) as Config` | `parseConfig(text)` returning `Config`, narrowing `unknown` |
| `enum Kind { A, B }` | `const Kind = { A: "a", B: "b" } as const; type Kind = (typeof Kind)[keyof typeof Kind]` |
| `namespace X` | an ES module |
| `export default` | a named export |
| a missing switch case | `assertNever(value)` in the default arm |

Small sanctioned helpers, one module each:

- `src/assert.ts`: `assertDefined`, `assertNever`, `mustGet`.
- `src/parse.ts` or `*.parse.ts` next to each boundary: hand-written guards returning the
  domain type. No schema dependency until a second consumer exists, per the house rule.

## The rewrite plan

One step per flag cluster, each acceptance running the thing. The last step deletes the
suppressions file.

1. **type-gate-install**: add `tsconfig.strict.json` with the flags that already pass, add
   ESLint and typescript-eslint, add the two scripts, generate
   `eslint-suppressions.json`, protect the config paths in Conductor. Acceptance: both
   commands exit 0, and a deliberately introduced `as` makes the lint command exit 1.
2. **type-gate-policy**: `policy.requireStrictTypes`, automatic acceptance injection,
   protected-path diff, `typegate.config_changed` audit, repair prompt block. Acceptance:
   a UI-less plan step with a new `as` fails and the retry prompt contains the rule id.
3. **compiler-flags-1**: `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`,
   `allowUnreachableCode: false`, `allowUnusedLabels: false`, `erasableSyntaxOnly`.
   Acceptance: strict typecheck exits 0, count of those errors before and after in the
   artifact.
4. **compiler-flags-2**: `noPropertyAccessFromIndexSignature`, `noUncheckedSideEffectImports`.
5. **compiler-flags-3**: `exactOptionalPropertyTypes`. Expect the largest single batch;
   replace `field?: T` plus `undefined` assignments with explicit unions where the state is
   real.
6. **no-any-sweep**: remove the 7 explicit `any` and turn on `no-unsafe-*`.
7. **no-assertion-sweep**: remove the 298 `as` and 76 `!`, rule by rule, using the
   cookbook. Acceptance: the suppression count drops to the next milestone and no new
   suppressions appear.
8. **branded-ids**: brand `PlanId`, `StepId`, `SessionId`, `RunId`, `WorkspaceId` with
   validating constructors. Acceptance: a type test proves raw strings do not compile.
9. **type-tests**: `test/types.ts` with `expect-type`, compiled by tsc so a broken
   invariant is a build error.
10. **zero-mode**: `eslint-suppressions.json` is `{}`, every strict flag is on, and the gate
    runs in `mode: zero`. Acceptance: both commands exit 0 from a clean checkout.

## What I recommend, and why

ESLint, not Oxlint, for the authoritative gate. The deciding factor is the ratchet: 571
compiler errors and 298 assertions cannot be fixed in one step, and ESLint's suppression
file is the only verified mechanism that shrinks automatically and fails when stale.
Oxlint is faster and covers the rules, but its lack of a suppression file means writing our
own baseline format, which is more code and a new failure mode.

Keep Biome for formatting. Do not try to make Biome the type gate; it has no rule that bans
`as` outright.

Keep `tsc` for types. Do not let the linter's `--type-check` replace it; the two answer
different questions.

## Open decisions

1. ESLint versus Oxlint. Recommendation above; the cost is roughly a second or two per
   step on this repo size.
2. Whether `@ts-expect-error` is allowed at all, or only in tests with an issue link.
3. Whether to adopt a schema library at boundaries (`zod`, `valibot`) or keep hand-written
   guards for now. House rule says wait for a second consumer.
4. Whether branded ids are required for every id or only for ids that are passed as plain
   strings across a module boundary.
5. Whether the gate should run on every step or only on steps that touch `.ts` files. The
   former is simpler and impossible to game; the latter is faster.

## Sources

- TypeScript 5.8 release notes, `--erasableSyntaxOnly`:
  https://devblogs.microsoft.com/typescript/announcing-typescript-5-8/
- TypeScript tsconfig reference, `erasableSyntaxOnly`:
  https://www.typescriptlang.org/tsconfig/erasableSyntaxOnly.html
- `@tsconfig/strictest`:
  https://github.com/tsconfig/bases/blob/main/bases/strictest.json
- typescript-eslint `consistent-type-assertions`:
  https://typescript-eslint.io/rules/consistent-type-assertions/
- typescript-eslint `no-restricted-types`:
  https://typescript-eslint.io/rules/no-restricted-types/
- ESLint bulk suppressions:
  https://eslint.org/docs/latest/use/suppressions
- ESLint CLI reference:
  https://eslint.org/docs/latest/use/command-line-interface
- Oxc type-aware linting:
  https://oxc.rs/docs/guide/usage/linter/type-aware.html
- Oxc `consistent-type-assertions`:
  https://oxc.rs/docs/guide/usage/linter/rules/typescript/consistent-type-assertions.html
- Oxc `no-non-null-assertion`:
  https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-non-null-assertion.html
- Oxc `no-namespace`:
  https://oxc.rs/docs/guide/usage/linter/rules/typescript/no-namespace.html
- Oxc `import/no-default-export`:
  https://oxc.rs/docs/guide/usage/linter/rules/import/no-default-export.html
- Oxc `switch-exhaustiveness-check`:
  https://oxc.rs/docs/guide/usage/linter/rules/typescript/switch-exhaustiveness-check.html

## Installed gate (2026-12-07)

- `bun run typecheck:strict` uses `tsconfig.strict.json`, which adds
  `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`,
  `noImplicitReturns`, `noUnusedLocals`, `noUnusedParameters`,
  `allowUnreachableCode: false` and `strictBuiltinIteratorReturn` on top of the
  existing strict flags. It currently reports 628 errors (392 distinct) and
  compares them with `tsconfig.strict-baseline.json`; a new error fails.
- `bun run lint:strict` runs ESLint with type information and
  `consistent-type-assertions: never`, `no-non-null-assertion`,
  `no-explicit-any` and the `no-unsafe-*` family. Existing violations are
  bulk-suppressed in `eslint-suppressions.json` (208 files).
- ESLint runs from `tools/typecheck`, which pins TypeScript 5.9 because the
  root TypeScript 7 package ships the native compiler without the JavaScript
  compiler API that typescript-eslint requires. `bun run tools:install`
  provisions it on a fresh clone.
- The `type-ratchet` step fixes errors and removes suppressions; neither
  baseline is expected to survive it.

### Ratchet result (2026-12-07)

`tsconfig.strict-baseline.json` is empty. The strict config now enforces
`noImplicitReturns`, `noUnusedLocals`, `noUnusedParameters`,
`allowUnreachableCode`, `allowUnusedLabels` and `strictBuiltinIteratorReturn`
with zero errors. Two flags are **staged**, not abandoned:

- `noPropertyAccessFromIndexSignature`: 527 accesses across boundary code. A
  compiler-driven codemod correctly identifies them, but applying it safely
  needs a separate reviewed sweep, so the flag waits.
- `exactOptionalPropertyTypes`: 74 object literals pass explicit `undefined`
  to optional properties. Fixing that means changing the domain contracts to
  `prop?: T | undefined`, which is its own change.

ESLint suppressions shrank from 1,897 to 1,831 sites. `no-unused-vars` uses
`^_` ignore patterns, `require()` imports are static, and the floating
promises are explicitly `void`ed.

### Sweep status (2026-12-07)

- **Non-null assertions in `src`: 0.** The 83 sites were replaced with
  `mustExist` at row read-back points, explicit guards, `??` fallbacks, or
  restructured loops. A precedence bug in `skills.ts` (`match[1] ?? "".split()`)
  was caught by the suite and fixed.
- **`as` in `src`: 287 remain.** They are boundary casts, not logic: SQLite
  rows (`as PlanRow`, `as RunRow`), JSON-RPC arguments (`as string | undefined`,
  `as Record<string, unknown>`), and parsed payloads. Removing them means
  runtime validators for each boundary type, which is a separate change. The
  ESLint suppressions record them precisely (605 sites across tests and
  production).
- **Branded ids:** `shared/ids.ts` defines `Ulid`, `WorkspaceId`, `SessionId`,
  `PlanId`, `StepId`, `RunId`, `ApprovalId`, and `ulid()` now returns `Ulid`.
  Row fields still store strings and will adopt the brands in a schema pass.
- **`assertNever`:** exported since the first strict pass. No `switch` in the
  tree is over a closed discriminated union today (all five switch on open
  strings), so there is nothing to add a default to without inventing one.

### Compile-time tests (2026-12-07)

`test/types.test.ts` uses `expect-type`; the assertions run under
`typecheck:strict` and are no-ops at runtime. It locks:

- `PlanId`, `StepId`, `SessionId`, `RunId` are assignable to `string`, but not
  the reverse, and never to each other;
- `ulid()` returns `Ulid`, and `brand("...")` returns the requested brand;
- `mustExist` turns `T | null | undefined` into `T`;
- `AcceptanceCriterion` narrows to `command`, `artifact` and `file` with the
  right fields;
- `assertNever` takes `never` and returns `never`;
- `parseJson<T>` returns exactly `T`.
