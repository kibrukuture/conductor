# The Conductor check

The Conductor check is the one verdict a target's code must pass before a plan can
finish. It is Conductor's own code, rules and compiler. Nothing in the target
(scripts, configs, AGENTS.md, skills, environment) can change what it checks or
how.

## What runs

`conductor check [path] [--ref <commit>] [--json]`, and the same function after
every step and before every merge.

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
5. **Type check** with Conductor's pinned TypeScript 6.0.3 compiler and the
   settings in `domain/compiler-options.ts`: `strict` and every stricter switch,
   `allowJs: false`. Nothing is read from the target's `tsconfig.json`: a setting
   that only says where things are can still hide a file or swap a type. Conductor
   writes that file itself, with the same settings, so an editor says what the
   check says. Aliases a project had of its own (`@/x`) therefore mean nothing
   here; Conductor rewrites such imports to `#src/…`.

6. **A way in (`CTS-NO-ENTRY`)**, judged before a merge only. Code that nothing but
   its own tests can reach is not finished: package.json must name a file or package
   that starts it (`start`, `bin`, `exports`), or there is an `index.html`.

## The verdict

| State          | Meaning                                                                  |
| -------------- | ------------------------------------------------------------------------ |
| `compliant`    | no finding                                                               |
| `noncompliant` | a rule or type finding                                                   |
| `unverified`   | nothing to check, a file that cannot be judged, or changes not committed |
| `error`        | not a repository root, no such commit, or the checker failed             |

Only `compliant` passes. Every verdict carries the git tree hash it judged and
the checker version, and the final check writes the whole verdict into the audit
log. A step or plan that does not pass goes back to an agent with the findings,
as often as it takes.

Each finding is `{ ruleId, file, line, column, message, fixRecipe }`; the fix
recipe says what to write instead.

## The rules are told before they are checked

Every step prompt carries a "Code rules" section generated from the same list the
check applies (`renderCodeRules`), so the text and the check cannot drift. It is
never cut to fit the token budget. Each source rule holds its own bad and good
examples, and a test runs the checker on all of them.

## Projects Conductor did not write

Such a project starts with findings of its own, often thousands.

- **Work on it answers for what it adds.** A step or an order passes when it brings
  no finding that was not there before, and its tests fail nowhere they did not
  fail before. The comparison is made against the commit the work started from,
  with Conductor's setup in place there too. If that commit cannot be checked,
  the work does not pass.
- **Conductor cleans up the rest by itself.** When no order is open, it first does
  what needs no agent: settings, imports, layout. Then agents rewrite the
  remaining files in small plans that each merge, with the files that most others
  depend on first. The task is to change how the code is written and never what it
  does; where code has no test, one is written first that records what it does.
- **Orders go first.** An order that comes in during a clean-up stops it: finished
  steps are merged, the rest is dropped and found again later. An order is not
  made to clean the files it touches, because that would hide the change the
  owner asked for in a rewrite.
- A file no agent manages to clean waits until everything else is clean.

The number of findings left is kept in Conductor's own state, never in the project.
