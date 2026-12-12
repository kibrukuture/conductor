# The Conductor check

The Conductor check is the one verdict a target's code must pass before a plan can
finish. It is Conductor's own code, rules and compiler. Nothing in the target
(scripts, configs, AGENTS.md, skills, environment) can change what it checks or
how. This replaces the old configurable repository gate (`policy.repoGateCommand`,
default `bun run gate`), which ran whatever the target's `package.json` said. A
target whose `gate` script was `true` passed every plan.

## What runs

`conductor check [path] [--ref <commit>] [--json]`, and the same function from
the final gate.

1. **Git decides the files.** The commit (`--ref`, or HEAD) is read with
   `git ls-tree` and `git cat-file --batch`, and Conductor writes the blobs into
   its own temporary folder. No checkout runs, so no hook, smudge filter,
   `export-ignore` attribute or `core.fsmonitor` of the target can run code or
   hide a file. Without `--ref`, the working tree must also match HEAD.
2. **Allowed syntax (`CTS-SYNTAX`).** Conductor TS is a list of what may be
   written (`application/allowed-syntax.ts`), not a list of what may not. A
   construct nobody listed is rejected, so a new TypeScript feature or an unknown
   trick fails by default. Rejected today, each with what to write instead:
   `enum`, `namespace`, `var`, `==`, `delete`, `for...in`, decorators, setters,
   `static`, getters, `export *`, labels and more. `export default`, side-effect
   imports and `extends` stay allowed: tools and frameworks need the first two, and
   banning the third prevents no bug.
3. **Named syntax rules**, read with the same TypeScript parser as the type check:
   no `as` (except `as const`), no `<T>value`, no non-null `!` (including
   `let x!: T` and `field!: T`), no `any`, and no `@ts-ignore`,
   `@ts-expect-error` or `@ts-nocheck`.
   Lies to the type checker are rejected too: a hand-written `value is T`
   or `asserts value is T` (`CTS-PREDICATE`), `declare` and `.d.ts` files (`CTS-DECLARE`), overloads
   (`CTS-OVERLOAD`), and `{}`, `object`, `Object`, `Function` as types
   (`CTS-VAGUE-TYPE`). A function's type parameter that no parameter uses is
   rejected as well (`CTS-RETURN-GENERIC`): in `read<T>(text: string): T` the
   caller picks the type and nothing checks it.
   Traps of JavaScript itself are rejected because they compile and still do the
   wrong thing: an empty `catch` (`CTS-EMPTY-CATCH`), throwing something that is not
   an error (`CTS-THROW`), `let` at the top of a module others import
   (`CTS-MODULE-STATE`), a function that only calls itself (`CTS-SELF-CALL`),
   `eval`, `Proxy`, `Object.assign` and friends (`CTS-DYNAMIC-CODE`), and `import()`
   of a computed path (`CTS-IMPORT-PATH`). A relative import is rejected with its
   exact replacement and the `package.json` line it needs (`CTS-RELATIVE-IMPORT`).
   Three more are read from the types: a promise that is started and forgotten
   (`CTS-FORGOTTEN-PROMISE`), a number that may be missing used as a condition or
   with `||`, where a real 0 counts as missing (`CTS-NUMBER-CONDITION`), and
   changing a list that came in as a parameter (`CTS-CHANGED-INPUT`).
4. **No leaked `any` (`CTS-ANY-LEAK`)**, read from the type checker. A value from
   `JSON.parse`, `response.json()` or an untyped package may only go where `unknown`
   is expected, so it has to be decoded before anything reads it. A file with a type
   error is judged on that error first.
5. **Type check** with Conductor's pinned TypeScript 5.9 compiler API and its
   strict flag set (`strict`, `exactOptionalPropertyTypes`,
   `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`,
   `noImplicitReturns`, `noUnusedLocals`, `noUnusedParameters`,
   `erasableSyntaxOnly`, `noUncheckedSideEffectImports`, `allowJs: false`, and
   the rest of `tsconfig.strict.json`). From the target's `tsconfig.json` only
   `paths`, `baseUrl`, `jsx`, `lib` and `types` are read.
   `extends` is not followed. Every strictness flag is forced.

## The verdict

| State          | Meaning                                                                      | Final gate                                 |
| -------------- | ---------------------------------------------------------------------------- | ------------------------------------------ |
| `compliant`    | no finding                                                                   | passes, then the plan's extra criteria run |
| `noncompliant` | a rule or type finding                                                       | plan blocked (deterministic)               |
| `unverified`   | JavaScript source, a symlinked source, no TypeScript, or uncommitted changes | plan blocked                               |
| `error`        | not a repository root, no such commit, or the checker failed                 | one retry, then blocked                    |

Only `compliant` passes. Every verdict carries the git tree hash it judged and
the checker version, and the final gate writes the whole verdict into the
`plan.final_check_passed`, `plan.final_check_failed` or
`plan.final_check_retried` audit row.

Each finding is `{ ruleId, file, line, column, message, fixRecipe }`; the fix
recipe says what to write instead.

## The rules are told before they are checked

Every step prompt carries a "Code rules" section generated from the same list the
check applies (`renderCodeRules`), so the text and the check cannot drift. It is
never cut to fit the token budget. Each source rule holds its own bad and good
examples, and a test runs the checker on all of them.

## What does not exist yet

- **A repair loop after a failed final check.** A noncompliant plan is blocked;
  the agent is not yet sent the diagnostics to fix them (PR-3).
- **Per-step checks.** Steps still pass on their own acceptance criteria; the
  Conductor check runs only in the final gate (PR-3).
- **Lockdown.** The check reads the target's installed `node_modules` for type
  declarations, Conductor state still lives inside the target, and the agent is
  not sandboxed (LOCK-1 to LOCK-3).
- **The plan's extra final criteria** still run as shell commands in the
  workspace root, not on the plan branch, with Conductor's environment.
