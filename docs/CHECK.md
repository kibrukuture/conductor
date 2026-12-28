# How Conductor judges

One check, the same everywhere: before a commit, before a push, when an agent wants to
stop, and on GitHub. It is Conductor's own code, rules and compiler. Nothing in the project
(scripts, settings, instructions for agents, environment) can change what it checks or how.

## What happens

1. **Git decides the files.** The commit (`--ref`, or HEAD) is read with
   `git ls-tree` and `git cat-file --batch`, and Conductor writes the blobs into
   its own temporary folder. No checkout runs, so no hook, smudge filter,
   `export-ignore` attribute or `core.fsmonitor` of the target can run code or
   hide a file. Without `--ref`, the working tree must also match HEAD. `--work` reads the folder
   itself instead, for whoever is still writing.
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
4. **What only the types show.** `any` that nobody wrote (`CTS-ANY-LEAK`): a value from
   `JSON.parse`, `response.json()` or an untyped package may only go where `unknown` is
   expected, however deep it is wrapped in lists, records, maps or promises. An object
   printed as `[object Object]` (`CTS-OBJECT-TEXT`), and a `switch` that forgets a case
   (`CTS-OPEN-SWITCH`). A file with a real type error is judged on that error first.
5. **Type check** with the newest TypeScript (7.1.2) and the settings in
   `domain/compiler-options.ts`: `strict` and every stricter switch. Nothing is read from
   the project's `tsconfig.json`: a setting that only says where things are can still hide
   a file or swap a type. `conduct fix` writes that file with the same settings, so an
   editor says what the check says.
6. **The project as a whole.** Circles of imports, borders between its parts, copies of the
   same function, exports nobody uses, code only tests use, and files nobody imports
   (`CTS-SPARE-FILE`).
7. **Tests.** Switched off, empty, or comparing nothing (`CTS-TEST-NO-COMPARISON`). With
   `--base`, a test that is gone although what it tests is still there. `conduct prove`
   goes further: it changes `>=` to `>` in a copy and sees whether any test fails.
8. **Keys.** Every file of every kind is searched for keys and passwords (`CTS-SECRET`). The
   key itself is never repeated, not even in the finding.

## The verdict

| State          | Meaning                                                                  |
| -------------- | ------------------------------------------------------------------------ |
| `compliant`    | no finding                                                               |
| `noncompliant` | a rule or type finding                                                   |
| `unverified`   | nothing to check, a file that cannot be judged, or changes not committed |
| `error`        | not a repository root, no such commit, or the checker failed             |

Only `compliant` passes, and only it exits with 0. A verdict carries the git tree it judged,
the version of the rules and the compiler, which apps it looked at, and which languages it
did not. `--json` gives all of it to programs.

## Rules a project adds

`conduct learn` turns a bug into a rule in `conductor.rules.json`. A pattern is a piece of
code with gaps: `$NAME` stands for one piece, `$$$` for any number of arguments. Each rule
brings code it has to catch and code it has to leave alone, and one that does not do both is
a finding. The file can only add. It has no word for switching a rule of Conductor's off, and
taking a rule out again is a finding in the pull request that does it.

## Speed

`check` judges from zero, and that is what counts for a merge. `--quick`, `--work` and `watch`
remember the answer for each file together with everything it depends on: its own text, every
file it reaches, the packages, the rules and the compiler. When any of that changes, the file
is judged again.

## A project's own code

Only `check --tests` and `prove` run it, and only in a closed box: it sees its own folder and
nothing else of the computer, no keys, and nothing of the environment it was started from. On
a Mac the system makes that box, on Linux `bubblewrap` does.
