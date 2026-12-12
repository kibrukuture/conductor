# Next master plan: landing, imports, no `as`, and the rest

Proposal, 2026-12-07. Written from `21-ledger-audit.md` and
`22-browser-and-types-research.md`. Nothing here is implemented. Review it, change
the steps you disagree with, then create the plan in a new Conductor session.

## Goal

Make Conductor able to finish what it starts: land every completed plan into `master`
through a guarded, CI-checked merge; make imports and types impossible to fake; finish
the remaining ledger items; keep visual proof deterministic.

## Rules for this plan

- One step, one outcome. Every acceptance runs a command that can fail.
- No step is "remove all `as`" in one commit; the gate lands first, then batches shrink
  the baseline to zero.
- No step changes a gate to make it pass. If a gate is wrong, the step changes the gate
  and proves the new one with fixtures.
- The current branch is landed first. Everything else is built on `master`.

## Decisions to confirm before dispatch

| #   | Decision          | Recommendation                                                                                                                                                                                                                                                     |
| --- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | Import prefix     | `#src/*` from `package.json` `imports`, with explicit `.ts` extensions. Node-standard, runtime-enforced, one map, one gate. Do not use `~/`.                                                                                                                       |
| D2  | Schema library    | Zod v4 for boundary decoders. ArkType if inference quality matters more than ecosystem; typia only if a build transformer is acceptable (it is not, today).                                                                                                        |
| D3  | Browser           | Keep Playwright as binary provider + direct Chromium capture. Browser Use/Stagehand/Browserbase only for future exploratory dogfood, never acceptance.                                                                                                             |
| D3b | Rule strictness   | No warn mode, no temporary exception, no waived check. A plan passes only when every rule passes. Baselines and suppressions are debt with a deadline of zero; the final gate fails on any remaining one.                                                          |
| D4  | Landing           | Only complete plans land. Rebase, full gate on the combined tree, protected `master`, required CI, merge queue, merge/rebase merge (never squash).                                                                                                                 |
| D5  | Terminal evidence | asciinema `.cast` is the primary record of a real command session; agg + ffmpeg make the MP4. VHS makes the deterministic final demo. The cast is never replaced by the video.                                                                                     |
| D6  | Computer use      | Cua sandbox plus the existing Conductor model. No second agent framework. Sandbox only, action log + video required, deterministic final assertion, bounded repair loop. Archived projects (UI-TARS Desktop, Bytebot) are not adopted.                             |
| D7  | AI merge          | The AI is a required check, not a reviewer approval. It may block or pass, never waive a deterministic gate. Conflicts use Mergiraf first, then a model with generate-validate-retry, then the full gate. Auto-merge runs only when every required check is green. |

## Dispatch shape

This is a roadmap, not one monolithic plan. Dispatch it as four Conductor plans so a
blocked step does not stall everything and the budget stays sane:

| Plan                               | Steps              | Outcome                                                                                                 |
| ---------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------- |
| 1. Landing and imports             | A1–A10, B1–B4 (14) | `master` protected, AI merge gate calibrated, this branch landed by the bot, `#src` enforced everywhere |
| 2. No `as` and truth binding       | C1–C8, D1–D3 (11)  | assertion gate at zero, decoders at every boundary, runs bound to commits                               |
| 3. Visual, computer use, remaining | E1–E4, F1–F13 (17) | terminal and screen evidence, Cua loop, skills, campaign lock, tamper guard                             |
| 4. Zero exceptions and final       | H1–H9, G1 (10)     | no suppressions, no baselines, no soft proofs, strict flags, final proof                                |

Plan 1 must land before Plan 2 starts. Plan 2 and 3 can overlap only if they touch
different capabilities; the merge queue decides the landing. Plan 4 starts only after
Plans 2 and 3 have removed the debt it is meant to delete.

## Dispatched plans (2026-12-07)

All four plans exist in Conductor on session `01M96KQH04Q2GJVD2ZK2B4TBV3`.
Plan 1 is active; Plans 2 to 4 are drafts and are not allowed to dispatch until their
predecessor lands.

| Plan                                         | Conductor id                 | Status                      | Steps |
| -------------------------------------------- | ---------------------------- | --------------------------- | ----- |
| 1. AI landing and #src imports               | `01M994RWTC1BHP5GVGC8V1Q8PS` | active, `land-policy` ready | 14    |
| 2. No `as`, boundaries and truth binding     | `01M994TGC179H8ZP8YFS44H83V` | draft                       | 11    |
| 3. Visual, terminal, computer use, remaining | `01M994TWGJNFX89RF2ZNMCPK2G` | draft                       | 17    |
| 4. Zero exceptions and final proof           | `01M994V56W86ATZG3FY7GRVB51` | draft                       | 10    |

Creating all four as drafts is intentional: nothing is dropped, but they do not run in
parallel on one branch. After Plan 1 lands, Plan 2 is submitted and activated with the
same `submitPlan` path. Plans 3 and 4 follow the same rule.

## Phase A: landing (must be first)

### A1 `land-policy`

Build `landPlan` as a guarded operation: fetch, verify the plan branch base is an
ancestor of the current `master`, verify every step is done, rebase the plan branch,
run the full gate on the rebased tree, then move `master` with a compare-and-swap push.
Refuse paused/blocked/cancelled plans, a failed gate, a moved `master`, a protected
branch, force and delete. Record `plan.landed` in `truth_events`.

Acceptance: `bun test test/land-policy.test.ts` (real temporary repositories: clean
landing, moved master, failed gate, incomplete plan, conflict, force refusal).

Depends: none.

### A2 `land-ci`

Add `.github/workflows/ci.yml` running the exact acceptance gate on `pull_request` and
`merge_group`, with Bun and the visual tools installed. The job name is the required
check name.

Acceptance: `bun run scripts/ci-workflow.ts --check` (parses the workflow, asserts both
events and the gate command, then runs the gate locally).

Depends: A1.

### A3 `land-protection`

Configure and verify `master`: required status checks, up-to-date branches, merge queue,
no force, no delete, administrators included, squash disabled. The script uses `gh api`
and is idempotent; a token without admin fails with the exact missing permission.

GitHub rejects the `merge_queue` ruleset rule for this personal public repository (HTTP
422, `Invalid rule 'merge_queue'`). The step records the fallback in
`.github/protection.json`: `mergeQueue: serialized-cas`. `landPlan` already serializes
landings with a compare-and-swap ref update and a non-force push. The check fails if
neither the GitHub rule nor the recorded fallback exists. A repository owned by an
organization can remove the marker and apply the real queue.

Acceptance: `bun run scripts/protect-master.ts --check`.

Depends: A2.

### A4 `merge-referee`

Build the referee that makes an AI merge decision explicit and auditable. Input: plan
branch, base commit, diff, passing and failing checks, conflict resolution, evidence
hashes. Output: a structured verdict with `decision: "pass" | "block"`, findings, file and
line for each finding, and the exact check or reproduction that supports it.

Hard rules, before the model speaks: any red required check, secret finding, unapproved
protected path, gate-file change, conflict marker, missing evidence or unbound step is a
block. The model can only add a block; it can never waive one. Use Adversarial Review:
a reviewer finds defects, a critic attacks the review and must name a concrete alternative
or evidence gap. Agreement without evidence fails closed. A different model family is
preferred for the critic; if only one model is available, the critic runs with a separate
prompt and a structured disagreement requirement.

Acceptance: `bun test test/merge-referee.test.ts` (seeded bug blocked, red gate blocked,
gate-file change blocked, false consensus blocked, clean diff passes, same fixture gives
the same verdict).

Depends: A1.

### A5 `merge-gate-ci`

Add the `ai-merge-review` GitHub Actions job on `pull_request` and `merge_group`. It is
advisory and is not a required status check; `gate` is the merge authority. The job
runs the referee and reports the required check. There is no `continue-on-error`, no
`allow-failure` input, no bypass label. A missing model key fails the check, it does not
skip it. The review model's name, prompt hash, diff hash, verdict and findings are written
to the job summary and the truth log.

GitHub does not count a bot approval as a human review, so `master` must require the check,
not a review approval. A GitHub App or a scoped token may enqueue or merge, but only after
every required check is green.

Acceptance: `bun run scripts/ci-workflow.ts --check --ai` (both events present, no
continue-on-error, no waiver, local fake-model run produces pass and block outcomes).

Depends: A2, A4.

### A6 `conflict-resolver`

Resolve plan-branch conflicts without a human, with a hard fail:

1. rebase the plan branch on `master`;
2. run Mergiraf first for syntax-aware merges;
3. send remaining conflict hunks to the model with generate-validate-retry; reject any
   output that leaves conflict markers or does not parse;
4. regenerate lockfiles and generated files instead of merging them;
5. block if a conflict touches a gate file or a protected path;
6. run the full gate on the rebased tree; a failing gate blocks, never merges.

Merge-Bench reports that the best models resolve less than 60% of merge conflicts, so the
model is never trusted on its own. The tests are the authority.

Acceptance: `bun test test/conflict-resolver.test.ts` (Mergiraf fixture, semantic fixture,
gate-file conflict blocked, marker output blocked, gate failure blocked).

Depends: A1, A4.

### A7 `merge-calibration`

Review latency: a 90k-character chunk costs 185s with thinking on (22,692 reasoning
tokens) and 17s with `reasoning_effort: none`, both returning structured findings. The
referee therefore reviews without thinking by default, admits chunks in concurrency six,
and caches each verdict by model, reasoning mode and prompt hash under
`.conductor/review-cache`. CI restores and saves that cache, so a push reviews only the
chunks it changed. The CI referee runs DeepSeek V4.1 Flash on OpenCode Go on every chunk. Its findings are
advisory. The deterministic gate is the merge
authority; a model finding blocks only when it is a hard, reproducible failure: a secret,
a deleted gate file, a conflict marker, a failed required check, missing evidence, a
missing commit or an unbound step. A commit that changes a gate file must carry a
`Conductor-Gate-Work:` trailer with the reason; that is a visible, per-commit declaration,
not a blanket allowance. A model error is recorded and does not block. The critic is an
auditor, not a fourth juror: it can require evidence for a clean approval but cannot add
a blocking finding of its own. This is the same vote threshold the production reviewers
use, and it matches the measured precision of single-model review (~50-63%), which is far
too low for a single veto. The cache reuses an
identical review, it never waives one.

Before auto-merge is enabled, prove the referee on history. Run it over the existing plan
commits and a seeded set of regressions (a deleted test, a weakened assertion, a broken
route, a leaked secret, a gate-file edit). Require zero false approvals on the seeded
set and a recorded false-block rate on clean commits. Store the result and the exact
fixtures in `merge-calibration.json`. Auto-merge refuses to start without a fresh
calibration.

Acceptance: `bun test test/merge-calibration.test.ts` (every seeded regression is caught,
zero false approvals, the report hashes match, stale calibration blocks auto-merge).

Depends: A4, A5.

### A8 `auto-merge`

Open a PR from the plan branch to `master`. If the GitHub merge queue is available, let it
validate the combined tree and enqueue only when `gate` is green; the AI review is advisory.
If `.github/protection.json` records `mergeQueue: serialized-cas`, do not call a GitHub
queue: call `landPlan` after both checks pass on the PR head, which serializes landings
with the compare-and-swap ref update and non-force push.
No human approval is required. A red check leaves the PR open and blocks the plan. The
queue id, merge commit, review verdict and check hashes are written to `truth_events`.
Force, delete, admin bypass and squash are disabled.

Acceptance: `bun test test/auto-merge.test.ts` (green enqueues, red does not merge, missing
review does not merge, admin bypass is off, squash is refused).

Depends: A3, A5, A6, A7.

### A10 `plan-branch-lifecycle`

A plan creates `conductor/<plan-id>` from the current `master` at activation, records
`base_commit` on the plan row, and refuses a duplicate branch or a foreign base. On landing,
the branch is kept until `plan.landed`, then deleted only by the landing operation.

`createPlanBranch` refuses a plan that already has a branch, a branch ref that already exists,
and a finished plan. `checkPlanBranch` refuses a plan without a recorded base, a branch that
lost its ref, and a branch that does not descend from its recorded base. `deletePlanBranch`
refuses without a `plan.landed` event and deletes through `update-ref -d <ref> <expected>`, so
a moved branch is not silently removed. Creation and deletion append `plan.branch_created`
and `plan.branch_deleted` to `truth_events`. Schema migration 24 adds the two plan columns.

Acceptance: `bun test test/plan-branch.test.ts`.

Depends: A1.

## Phase B: imports

### B1 `import-alias`

Adopt Node subpath imports in `package.json`:

```json
"imports": { "#src/*": "./src/*" }
```

`tsconfig.json` keeps `moduleResolution` `bundler` or `nodenext`; imports use explicit
`.ts` extensions (`#src/shared/core.ts`). This was verified today: Bun resolves it and
`tsc` resolves it. Remove every `paths` alias. Add a runtime smoke that imports a module
through `#src`.

The mapping is `"#src/*": "./src/*"`, so the explicit `.ts` is the last segment of the
specifier. `test`, `bench` and `scripts` also import their own files, so the same package
`imports` map exposes `#test/*`, `#bench/*` and `#scripts/*`. There is still one alias
system and no `tsconfig` paths. A bare `#src/shared/core` without the extension fails in
Bun and in `tsc` by design, and the test asserts both failures.

Acceptance: `bun test test/import-alias.test.ts` (Bun resolves `#src`, `tsc` resolves it,
the module executes, a bare `#src/foo` without extension fails by design).

Depends: A8.

### B2 `import-gate`

Add `scripts/imports.ts`: every repo-internal import in `src`, `test`, `bench`, `scripts`,
`bin`, `demo` must start `#src/`; `./`, `../`, absolute paths and any other alias fail;
`node:`, `bun:`, `bun:test` and bare packages pass; every `#src/x.ts` must resolve. Add
the mirroring ESLint restriction and fixtures that must fail.

Acceptance: `bun test test/import-gate.test.ts && bun run lint:imports`.

A zero-tolerance gate cannot pass while 1,443 relative imports remain, and a baseline
would be a waiver. The mechanical migration therefore ran inside B2: every internal import
in all six roots is now `#src/`, `#test/`, `#bench/` or `#scripts/` with an explicit
extension, `tsc` is clean and the full suite passes. B3 and B4 confirm each root stays at
zero after the other work lands.

Depends: B1.

### B3 `import-migrate-src`

Rewrite `src` imports to `#src/...ts`, one mechanical pass, no behaviour change, gate
zero.

The rewrite ran with B2. Today `src` has 755 `#src/` imports, zero relative imports and
zero imports of the sibling roots. The gate now enforces that direction: a file under
`src/` may only import through `#src/`, so production code cannot reach `#test/`,
`#bench/` or `#scripts/`. Typecheck and the full suite pass unchanged.

Acceptance: `bun run lint:imports && bun run typecheck:strict`.

Depends: B2.

### B4 `import-migrate-rest`

Rewrite `test`, `bench`, `scripts`, `bin`, `demo`; update any resolver in the structure
and naming gates. Explicit `.ts` extensions everywhere.

The rewrite ran with B2. B4's remaining defect was the structure gate: `resolveImport`
only understood `.`-relative specifiers, so after the migration the dependency graph
silently had zero edges and "0 violations" proved nothing. It now resolves `#src`,
`#test`, `#bench` and `#scripts`, and `scanDependencies` returns `edgeCount` so a test can
prove the graph is non-empty. The naming gate never resolved imports and needed no change.

Acceptance: `bun run lint:imports && bun test`.

Depends: B3.

### A9 `land-current`

Land `conductor/bootstrap-structure` through the AI merge gate (fast-forward today, no
conflicts), push `master`, keep the plan branch until `plan.landed` exists.

Acceptance: `bun run scripts/land-verify.ts` (full gate passed on the merge group; plan
commits are ancestors of `origin/master`; local and remote `master` are equal;
`plan.landed` and `merge.reviewed` exist).

Depends: A1, A2, A3, A4, A5, A6, A7, A8, B4.

## Phase C: no `as`, real boundaries

### C1 `assertion-gate`

Ban every `as` including `as const` with a custom AST rule (`TSAsExpression`,
`TSTypeAssertion`), plus `consistent-type-assertions: never`, `no-non-null-assertion`,
`no-explicit-any`. Seed the ratchet with today's counts: 286 `as` in `src` (15 `as const`),
15 `any` reports, 0 `!`. The ratchet only shrinks.

Acceptance: `bun test test/assertion-gate.test.ts && bun run lint:assertions` (fixtures
for `as`, `as const`, `!`, `any`; real count equals baseline).

Depends: B4.

### C2 `schema-kit`

Add Zod v4 and a `decode<T>(schema, input)` helper. Forbid `z.any()` and `z.unknown()`
schemas, and forbid introducing a schema without a malformed-input test. Derive types
with `z.infer`; no `as`. `defineSchema` carries the malformed input as part of the
definition, and `lint:schemas` runs in the CI gate.

Acceptance: `bun test test/schema-kit.test.ts`.

Depends: C1.

### C3 `row-decoders-core`

Decoders for plans, steps, runs, sessions and workspaces; replace the row casts in those
adapters. A bad row is a typed error with the table and column, not a cast. The assertion
ratchet dropped from 1,280 to 1,262 sites when the casts were removed.

Acceptance: `bun test test/row-decoders-core.test.ts`; assertion ratchet drops by the
removed count.

Depends: C2.

### C4 `row-decoders-rest`

Decoders for budgets, approvals, campaigns, events, artifacts, leases, memories and
models; replace the remaining row casts. `src/**/adapters` contains no row casts and the
assertion ratchet is down to 1,238 sites.

Acceptance: `bun test test/row-decoders-rest.test.ts`; `as` count in `src/**/adapters` is
zero.

Depends: C3.

### C5 `payload-decoders`

Decode MCP arguments, HTTP bodies, config files, webhook payloads and runtime events at
the boundary. Remove `any` from `mcp-http`, `oauth`, `t3-cli` and `webhooks`; all four
now read `unknown` and decode with `src/runtime/payloads.ts`.

Acceptance: `bun test test/payload-decoders.test.ts`.

Depends: C2.

### C6 `brand-predicates`

Replace the brand constructor's cast with validating predicates (`isPlanId(text): text is
PlanId`, ULID/UUID regex). Invalid ids throw; no `as`. Each id has `is*` and `assert*`;
`ulid()` validates its own output with `assertUlid`.

Acceptance: `bun test test/types.test.ts test/brand.test.ts`.

Depends: C1.

### C7 `as-zero`

Remove the remaining assertions in batches (engine, capabilities, agent, app, runtime,
telemetry, shared). `as const` is allowed and is not counted. After each batch the ratchet drops. The final step sets the baseline
to zero and turns the gate into a hard failure.

Acceptance: `bun run lint:assertions && bun run lint:strict && bun test`.

Depends: C3, C4, C5, C6.

### C8 `exhaustive-switch`

Enable `switch-exhaustiveness-check`; add `assertNever` to every closed union; a type test
adds a variant and expects a compile failure. The rule is on with
`considerDefaultExhaustiveForUnions`, and the webhook switch ends in `assertNever`.

Acceptance: `bun test test/exhaustive-switch.test.ts`.

Depends: C1.

## Phase D: truth and worktrees

### D1 `run-binding`

The runner records `base_commit`, `result_commit`, `result_tree`, `changed_paths_json`,
`evidence_hash`, `evidence_path` and `worktree_path` for every run; a step cannot be
`done` without a binding or an explicit `no_code_change` record.

Acceptance: `bun test test/run-binding.test.ts`.

Depends: A9.

### D2 `truth-strict`

Backfill old `done` rows to `unverified`; reconciler checks every bound step and no longer
skips unbound rows; stale blocks dependents; the status response carries `stale_reason`.
Migration 25 adds the column and performs the backfill; `unbound` is a finding reason, and a
step with no code change is a valid binding.

Acceptance: `bun test test/truth-strict.test.ts`.

Depends: D1.

### D3 `worktree-wiring`

Dispatch creates a worktree when the runtime supports a worktree session; the run works
there; verification merges with `mergeRunWorktree` and records the merged commit. If the
runtime cannot isolate, the step is blocked with a named gate, not silently shared.
Isolation is `policy.isolateWorktrees` (off by default for synthetic workspaces); when on,
`worktree_unsupported` and `worktree_failed` are the named gates.

Acceptance: `bun test test/worktree-wiring.test.ts`.

Depends: D1.

## Phase E: visual

### E1 `browser-doctor`

A real launch check: Playwright binary present, Chromium starts, a page renders, a PNG is
captured and asserted, a short video is encoded. Fall back to system Chrome if the
Playwright download is missing; report the exact command and version on failure. No
agentic browser in this path.

Acceptance: `bun test ./test/proofs/browser-doctor.ts` plus a real capture in the test.

Depends: A9.

### E2 `visual-wiring`

Wire failure before/after frames into `verifyStep`, baseline diffs for steps that declare
a baseline, and the completion video into plan finish. Keep the manual proof as a
fallback, not the only path.

Acceptance: `bun test test/visual-wiring.test.ts`.

Depends: E1, D1.

### E3 `terminal-evidence`

Add a `recordTerminal` capability: run a command under `asciinema rec` with a fixed
environment, keep the `.cast`, hash it, convert it to MP4 with `agg` and ffmpeg, and store
both as artifacts. A cast with zero events or a video outside 1 second to 45 minutes is a
capture error, not success. The cast format is v3; do not upload it anywhere.

Acceptance: `bun test test/terminal-evidence.test.ts` (a real command runs, the cast
replays, the MP4 has a probed duration, hashes match the files).

Depends: E1.

### E4 `terminal-wiring`

Every command criterion that declares `record: true` gets a cast in its evidence bundle,
and a plan completion can use a committed VHS `.tape` for the deterministic final demo.
The evidence manifest records the cast hash and the video hash. A plan cannot claim a
terminal demo without the cast.

Acceptance: `bun test test/terminal-wiring.test.ts` (a failing command still produces a
cast; a passed step's bundle lists both artifacts).

Depends: E3, D1.

## Phase F: remaining ledger

### F1 `skills-missing`

Add `design-review`, `observability-for-agents`, `naming-and-structure`, `dogfood`.
`type-safety` comes after C7.

Acceptance: `bun test test/skills.test.ts` (loads and content checks).

Depends: A9.

### F2 `dogfood-enforcement`

The step prompt enumerates the surfaces to exercise (CLI, HTTP, MCP, UI, error path) and
requires `.conductor/dogfood/<step>.json` with the surfaces actually exercised; a triggered
step gets an artifact criterion.

Acceptance: `bun test test/dogfood.test.ts`.

Depends: F1.

### F3 `campaign-thread-lock`

A partial unique index and a guarded claim: two active campaigns cannot share one
session. The second start is refused with the owner campaign id.

Acceptance: `bun test test/campaign-thread-lock.test.ts`.

Depends: A9.

### F4 `subq-cleanup`

Remove the SubQ model defaults from `bench/live-*.ts`, `bench/campaign-day.ts`,
`demo/t3-*.ts` and the MCP example. Use the configured model role instead.

Acceptance: `bun test test/no-subq.test.ts` (scans the tree and fails on the literal).

Depends: A9.

### F5 `acceptance-policy`

Turn on `requireStrongAcceptance`, require at least one negative criterion for any step
that touches an external boundary, and make weak acceptance fail plan lint.

Acceptance: `bun test test/acceptance-policy.test.ts`.

Depends: C2.

### F6 `transport-decision`

Remove the dead `mcpUrl`/browser reauth flow, or restore it with a live round trip. The
decision is recorded in `conductor.json` and docs, not left implicit.

Acceptance: `bun test test/transport.test.ts`.

Depends: A9.

### F7 `naming-hardening`

Add boolean prefixes, unit suffixes, plural collections, symmetric pairs and a ban on
`handle/process/manage/data` without a witness. Each rule has a failing fixture; the
ratchet starts at the current violations and shrinks.

Acceptance: `bun test test/naming-hardening.test.ts && bun run lint:naming`.

Depends: A9.

### F8 `skill-type-safety`

After C7, add the deep `type-safety` skill matching the enforced rules (no `as`, no `!`,
no `any`, decoders, brands, exhaustive switches, typed tests). A skill that lies about
the gate is worse than none.

Acceptance: `bun test test/skills.test.ts`.

Depends: C7, F1.

### F9 `computer-sandbox`

Install and pin the Cua sandbox for Linux locally. A `ComputerSession` starts a sandbox,
runs a command, takes a screenshot, moves the mouse, types, and stops the sandbox. It
exposes the TypeScript SDK, not a second planner. No host display, no host credentials,
no shared clipboard, no host filesystem.

Acceptance: `bun test ./test/proofs/computer-sandbox.ts` (starts a sandbox, verifies a known
window with a screenshot region assertion, stops it; skips with a named reason if the
host cannot virtualize, never silently passes).

Depends: E1.

### F10 `computer-feedback-loop`

A bounded dogfood loop for plans that build a UI or desktop surface:

1. launch the built thing in the sandbox;
2. observe with screenshots and the action log;
3. assert the declared deterministic criteria;
4. if it fails, write the failure frames, the action log and a repair prompt;
5. hand it to a repair step, rerun, up to `maxIterations`;
6. exhaustion blocks the step with the last evidence, never a pass.

The agent may decide what to fix. The engine decides whether the final check passed.

Acceptance: `bun test ./test/proofs/computer-feedback-loop.ts` (a deliberately broken page is
detected, repaired once, then passes; an unfixable page blocks after the budget).

Depends: F9, E2.

### F11 `browser-dogfood`

For web-only plans, use the sandboxed browser. Deterministic navigation and screenshots
use Playwright/CDP. Exploratory steps may use Stagehand v4 or Browser Use, but only inside
the sandbox, with an action log and a bounded task, and never as the only pass condition.
Chrome DevTools MCP or the OpenCode browser can be offered to the coding agent, not to the
daemon.

Acceptance: `bun test ./test/proofs/browser-dogfood.ts` (a deterministic page passes without a
model; an exploratory task is recorded and cannot satisfy acceptance alone).

Depends: F9.

### F12 `recording-policy`

Every computer-use or browser-dogfood session must produce: a video, a hashed action log,
screenshots, and a deterministic final result. A session missing any of these is a capture
error. The policy is checked before the step can be `done`, not described in a doc.

Acceptance: `bun test test/recording-policy.test.ts`.

Depends: F10, F11, E4.

### F13 `gate-tamper-guard`

A step may not rewrite its own referee. Protect the gate files (`scripts/structure.ts`,
`scripts/naming.ts`, `scripts/imports.ts`, `scripts/assertions.ts`, gate baselines,
`eslint-suppressions.json`, `tsconfig.strict*.json`) from a step commit without a
destructive approval token. A valid change is possible, but it is an explicit approved
act recorded in the truth log, not a side effect of making a test green. Active plan
acceptance criteria are immutable; only draft or awaiting plans can change them.

Acceptance: `bun test test/gate-tamper-guard.test.ts` (tampering refuses, approval allows,
the audit records both).

Depends: A1, C1.

## Phase H: zero exceptions

The earlier phases shrink debt. This phase deletes the exceptions themselves. A baseline
key, a suppression, an inline disable, a soft-size proof or a warn-only rule is an
exception, and the rule says they must reach zero.

### H1 `suppression-zero-src`

Remove every ESLint suppression and inline `eslint-disable` affecting `src`; fix the
underlying code with decoders, guards and typed tests. `eslint-suppressions.json` has no
`src` entries.

Acceptance: `bun run lint:strict && bun test test/suppression-gate.test.ts` (the gate fails
on an inline disable and on a non-empty src suppression count).

Depends: C7, D1.

### H2 `suppression-zero-tests`

Remove suppressions and inline disables from `test`, `bench`, `scripts`, `bin` and `demo`.
Test fixtures use decoders and typed builders, not casts.

Acceptance: `bun run lint:strict && bun test test/suppression-gate.test.ts`.

Depends: H1.

### H3 `baseline-zero`

Delete `structure-baseline.json`, `naming-baseline.json` and the strict-type baseline
keys. The gates fail on the first violation; no soft-size proof entry is accepted.

Acceptance: `bun run lint:structure && bun run lint:naming && bun run typecheck:strict`
with the baseline files empty.

Depends: H2, C7.

### H4 `split-engine-app`

Split every `src/engine` and `src/app` file over 300 lines: `service.ts` (580),
`cli/run.ts` (468), `mcp/tools.ts` (402), `http.ts` (348). One concept per file, behaviour
unchanged, tests green.

Acceptance: `bun test && bun run lint:structure` (no source file over 300 in those trees).

Depends: H3.

### H5 `split-runtime`

Split `integrations.ts` (583), `runtime/t3.ts` (416), `t3-cli.ts` (324) and `oauth.ts`
(321) below 300 lines.

Acceptance: `bun test && bun run lint:structure`.

Depends: H4.

### H6 `split-capabilities-agent`

Split `compaction.ts` (461), `dispatch-diagnostics.ts` (430), `git-policy.ts` (338),
`reconcile.ts` (305) and `agent/classifier.ts` (309) below 300 lines.

Acceptance: `bun test && bun run lint:structure`.

Depends: H5.

### H7 `split-shared`

Split `shared/db.ts` (599) and `shared/config.ts` (318) below 300 lines without breaking
migration order or config defaults.

Acceptance: `bun test && bun run lint:structure && bun run lint:migrations`.

Depends: H6.

### H8 `strict-flags-zero`

Enable `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`,
`noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns` and
`allowUnreachableCode: false` in the strict config. Zero errors, not a baseline.

Acceptance: `bun run typecheck:strict`.

Depends: H3, H7.

### H9 `no-exceptions-gate`

One meta-gate fails on any of: a baseline key, an ESLint suppression, an inline
`eslint-disable`, `@ts-ignore` or `@ts-expect-error` without an approval record, a soft
size proof, a `continue-on-error` gate job, or a warn-only rule. The only way through is
to remove the exception or change the rule with a reviewed fixture.

Acceptance: `bun test test/no-exceptions.test.ts` (fixtures for every exception kind,
all fail; the real tree passes).

Depends: H1, H2, H3, H8.

## Phase G: final

### G1 `final-proof-v2`

Full gate, one real plan on the current model, screenshot, completion video, one evidence
bundle, and a landing to `master` with CI green. The push must be visible in the truth
log and in `git ls-remote`, not just claimed.

Acceptance: `bun run scripts/final-proof.ts --check` (runs the gate, asserts the artifacts,
asserts `master` contains the plan commits and remote equality).

Depends: A9, C7, D2, D3, E2, E4, F1–F13, H1–H9.

## What is deliberately not in this plan

- Browser Use/Browserbase as an acceptance dependency. It solves a different problem.
- A second agent framework for computer use. Cua supplies the computer; Conductor already
  has the planner.
- Bytebot and UI-TARS Desktop as dependencies: both repositories are archived in 2026.
- A screen recording without the cast or action log. The video is the owner's view, not
  the machine record.
- Full desktop control outside a sandbox, or with host credentials. That is not a feature.
- A runtime TypeScript checker. It does not exist; decoders are the enforceable version.
- Auto-merging every branch. Only complete plans land.
- Allowing `as` at boundaries. Decoders replace it.
- New naming rules without a fixture. No prose-only rules.
- Rewriting the whole codebase in one step. The ratchet shrinks per batch and every batch
  is verified.

## Review questions

Decided by the user: `#src/*`, PR plus merge queue, AI merge, and zero exceptions.

Still open:

1. Should plan branches be deleted automatically after landing, or kept for a week?
2. Computer use: enable the Cua sandbox for UI/desktop plans only, or for every plan? The
   plan recommends UI/desktop only.
3. Terminal recording: record every command criterion, or only the ones marked
   `record: true`? The plan recommends opt-in.
4. The AI referee needs a model that is not the author. If only the same model is
   configured, accept a separate critic prompt plus calibration, or require a second
   provider for the merge gate? The plan recommends a second provider when available and
   a calibrated single model otherwise.
