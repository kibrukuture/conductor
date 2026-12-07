# Research: browser, types, imports, landing

2026-12-07. Sources were read, not remembered. Each claim below names the page that
supports it. Vendor benchmarks are labelled as vendor claims, not measurements.

## 1. Browser automation: Playwright is not the failure

### What actually failed here

- The visual capability is `playwright@1.65.2` plus a directly spawned Chromium. It does
  not use Playwright's protocol in tests; `captureScreenshot` calls
  `chromium.executablePath()` and drives the Chrome CLI. That was a deliberate response
  to Playwright's process handshake losing its pipes when many Bun test files launch
  browsers at once, recorded in `src/capabilities/visual/application/capture.ts`.
- It works: 22 visual tests pass, and the final proof produced a 79 KB PNG and a 16 s,
  283 KB MP4 from the real plan.
- So the observed struggle was orchestration under parallel tests, not an inability to
  launch a browser. Replacing Playwright would not have fixed it.

### The 2026 tool landscape

| Tool | Layer | What it is for | Why it is not a drop-in replacement for proof |
|---|---|---|---|
| Playwright | Browser runtime + test runner | Deterministic, code-first control of Chromium, Firefox, WebKit | It already works; it also installs the browser binary we use |
| Playwright MCP | MCP server over Playwright, 25 tools | A coding agent drives a browser one tool call at a time | Every step is a model turn; it is an agent interface, not an evidence engine |
| Chrome DevTools MCP | MCP server over Puppeteer/Chrome, 33 tools (3 in slim) | Debugging: traces, Lighthouse, network, console, memory | Chrome-only, token-heavy snapshots, meant for an agent session, not a daemon |
| Browser Use | Python agent over CDP | Open-ended tasks in unknown pages; cloud or local | A model decides the clicks; nondeterministic and token-costly, the opposite of evidence |
| Stagehand v4 | TypeScript/Python SDK over Playwright | Scripted flow with `act/observe/extract` where selectors break | It removed the built-in agent loop in v4; it is an SDK, not a proof runner |
| Browserbase | Hosted Chromium infrastructure | Concurrency, proxies, sessions, replay | Infrastructure, not a driver; adds a vendor and browser-hour cost |

Primary sources:

- Playwright browsers and install commands: https://playwright.dev/docs/browsers
- Playwright MCP vs Chrome DevTools MCP, tool counts and trade-offs:
  https://jared.lynskey.co.nz/en/posts/2026/playwright-mcp-vs-chrome-devtools-mcp/
- Chrome DevTools MCP README (Puppeteer-based, Chrome-only, 61.7k stars):
  https://github.com/ChromeDevTools/chrome-devtools-mcp
- Browser Use README (Python agent, CDP REPL, cloud browser, `$0.06`/browser-hour
  published there): https://github.com/browser-use/browser-use
- Stagehand vs Browser Use vs Playwright MCP, versions and the v4 change:
  https://drydock.si/guides/browser-use-vs-stagehand-vs-playwright-mcp
- A measured 6-task × 6-model × 3-server comparison (all passed; differences were time,
  turns and cost): https://hinaser.github.io/mcp-browser-dev-tools/comparison.html

### OpenCode / T3 Code already has a browser

The harness in this session exposes a `browser` namespace (44 tools) backed by
`@opencode/plugin-browser`: tabs, snapshots with refs, clicks, forms, screenshots,
console, network, tracing, Lighthouse, heap. It requires a desktop browser attached to
the session. That is excellent for the coding agent, and unusable for the Conductor
daemon, which has no desktop browser and must run unattended.

Sources:

- OpenCode browser plugin README, including the built-in `browser` skill:
  https://cdn.jsdelivr.net/npm/@opencode/plugin-browser@2.2.6/README.md
- An OpenCode browser plugin with 34 tools and the same bridge model:
  https://www.npmjs.com/package/@vymalo/opencode-browser

### Decision

Keep the deterministic capture stack. Do not replace Playwright with an agentic browser
for acceptance evidence.

1. Playwright stays as the browser binary provider; capture stays CDP/CLI-driven, with
   system Chrome as a fallback and a `browser-doctor` check that proves launch, screenshot
   and video before a plan needs them.
2. Chrome DevTools MCP and the OpenCode browser stay agent tools for exploratory
   debugging and dogfooding. They are never an acceptance source.
3. Browser Use / Stagehand / Browserbase are only considered for a future *dogfood*
   agent that explores the product UI. They add model variance and cost, so they cannot
   satisfy "deterministic evidence".
4. If download size matters, use `playwright install --only-shell` for headless-only CI.

## 2. TypeScript: there is no runtime type checking

### What is true

- TypeScript 7 is a Go-native compiler with 8–12× faster type checking; it does not
  change runtime behaviour, and 7.0 ships no programmatic API (7.1 is adding one).
  https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/
- Node's (and Bun's) TypeScript support strips types; it does not check them. "Runtime
  TypeScript" that validates annotations does not exist. Node type stripping refuses
  non-erasable syntax such as enums and parameter properties.
  https://dev.to/nazar-boyko/typescript-7-went-native-what-actually-changes-and-what-doesnt-6b3
- The enforceable equivalent is schema validation at every external boundary, with the
  static type derived from the schema (`z.infer`, ArkType, TypeBox) or generated by a
  transformer (typia).
  https://typia.io/docs/pure/ and
  https://tokenise.rosvetic.com/posts/zod-boundary-lint-gate-agent-type-casts/
- `@typescript-eslint/consistent-type-assertions` supports `assertionStyle: "never"`,
  but always allows `as const`. A custom rule is required for "never any `as`".
  https://typescript-eslint.io/rules/consistent-type-assertions/
- `no-unsafe-type-assertion` catches narrowing casts; it is type-aware.
  https://typescript-eslint.io/rules/no-unsafe-type-assertion/
- `switch-exhaustiveness-check` is the compiler-level exhaustiveness net.
  https://typescript-eslint.io/rules/switch-exhaustiveness-check/

### What that means for "no `as`, ever"

- 286 `as` in `src` (15 are `as const`, ESLint count), 15 `any` reports, 0 non-null in `src`.
- Branded ids do not need `as`: a type predicate
  `function isPlanId(text: string): text is PlanId` plus a ULID/UUID regex validates at
  runtime and narrows without a cast. Verified in a scratch TypeScript file today.
- `as const` is replaceable with `satisfies` plus an explicit readonly type, or a
  literal-typed declaration. The custom gate must ban `TSAsExpression` and
  `TSTypeAssertion`, not only rely on the standard rule.
- SQLite rows need decoders per table, not a generic `row<T>()` with a hidden cast.
  That is the largest single piece of work.

### Decision

No runtime checker, no "stricter TS runtime". The plan is: custom AST gate (all `as`
banned), schema kit at boundaries, row/payload decoders, brand predicates, exhaustive
switches, then remove the 286 casts table by table. The gate is the proof; the schema
tests are the runtime proof.

## 3. Imports: `~/` works here, but `#` is the standard

- Bun reads `tsconfig.json` path aliases at runtime. Verified today: a scratch project
  with `"paths": { "~/*": ["./src/*"] }` ran `import { hello } from "~/hello"` and
  printed the value under Bun.
- Node does not read `tsconfig.json`; `paths` is a type-checker-only map. The standard
  replacement is `package.json` `"imports"` with keys starting `#`, which Node resolves
  at runtime and TypeScript understands under `nodenext`/`bundler`.
  https://nodejs.org/api/packages.html#subpath-imports
- Node 24.14/25.4 allow `#/` as a key; TypeScript 6.0 supports it. Older Node needs
  `#src/*`.
  https://danholloran.me/posts/subpath-imports-with-the-path-alias-node-actually-understands
- `paths` alone is the classic "compiles, crashes at runtime" trap when another resolver
  is absent. https://www.habil.mx/en/blog/typescript-project-structure/

### Decision

The user wants `~/`. Conductor is Bun-only (`bun test`, `bun run`, Bun shebang, Bun in
CI), so `~/...` is enforceable. Implement one map, not two:

- `tsconfig.json`: `baseUrl: "."`, `paths: { "~/*": ["./src/*"] }`.
- A custom import gate: repo-internal imports must start `~/`; `./`, `../` and absolute
  paths fail; `node:`, `bun:`, and bare packages stay allowed; every `~/x` must resolve
  to a real file. ESLint `no-restricted-imports` mirrors it for editor feedback.
- A runtime smoke test imports through `~/` so a resolver regression fails the suite.
- Reject `#` in the same change. Two alias systems is how drift starts. If portability
  to Node ever matters, migrate `~` to `#` in one later step; do not run both.

## 4. Landing: merge complete plans, not every branch

- This repository has two branches: `master` and `conductor/bootstrap-structure`.
  `master` is an ancestor of the plan branch; the branch is 48 commits ahead. A merge
  today is a fast-forward with no conflicts. The user's conflict fear is valid for
  future parallel plans, not this one.
- `master` is unprotected and there is no `.github/`. No required checks, no merge
  queue, no CI.
- GitHub merge queue validates the combined tree (base + queued PRs), which is the only
  way to catch semantic conflicts that pass alone and break together.
  https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
  Required checks must run on `merge_group` or the queue waits forever.
- Branch protection can require up-to-date branches, status checks, linear history and
  no force/delete.
  https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches
- Trunk-based practice is short-lived branches merged at least daily; long-lived plan
  branches are the exception, and only because a plan is the unit of truth.
  https://www.ajayk.sh/blog/git-branching-strategies-trunk-based-2026
  (secondary; the DORA claim is quoted there)

### Decision

The user is right that merging needs a plan; they are wrong if that means "merge every
branch automatically". The policy should be:

1. A plan branch is created from the current `master` when the plan activates, and its
   base commit is recorded.
2. Only a plan whose every step is `done` and whose final gate passed on the current
   `master` may land. Paused, blocked, cancelled or abandoned branches never auto-merge.
3. Landing rebases the plan branch onto `master` (conflicts are resolved on the plan
   branch, never on `master`), reruns the full gate on the combined tree, then moves
   `master` with a compare-and-swap push.
4. `master` is protected: required CI on pull requests and merge groups, no force, no
   delete, admins included. The engine checks the protection via API and refuses to
   land if it is missing.
5. Use a merge commit or rebase merge, not squash: squash destroys the one-commit-per-
   step graph and the truth chain.
6. Parallel plans land one at a time through the queue; the queue reruns CI on the
   combined tree.
7. A conflict that cannot be resolved mechanically becomes a repair plan, not a hand
   edit. The branch stays; the plan is marked `blocked/needs-merge`.

## 5. Naming: harden only with enforceable facts

The current gate already enforces head nouns, specificity, siblings, cohesion,
co-change and a vocabulary. More rules earn their place only if they can be checked:

- boolean names start `is/has/should/can/wants`, never `not`;
- quantity names carry a unit (`Ms`, `Bytes`, `Pct`) and arrays are plural;
- paired operations are symmetric (`acquire/release`, `open/close`, `subscribe/unsubscribe`);
- exported names must have a glossary concept as their head;
- `handle/process/manage/data` are banned unless the type witnesses them.

These are additions to `scripts/naming-rules.ts` with fixtures and a ratchet, not prose.
The empirical case is already in `16-naming.md`; no new rule without a failing fixture
and a measurable reduction.

## 6. Rejected as not a "cure"

- Replacing Playwright with Browser Use: wrong layer, model variance, cost. Reject.
- A runtime TypeScript checker: does not exist; schema validation is the real tool. Reject
  the premise, keep the goal.
- Auto-merging every branch: ships abandoned work and conflicts. Reject.
- Allowing `as` "at boundaries": boundaries are exactly where a cast is a lie; decoders
  replace it. Reject.
- Maintaining `~` and `#` side by side: drift. Pick one. Recommend `~` only because the
  runtime is Bun; `#` is the standard if portability wins.
- New naming rules that cannot fail a fixture: reject.
- Browser cloud vendors as a dependency for local proof: no benefit at this scale.
