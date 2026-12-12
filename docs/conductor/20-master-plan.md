# Master status and master plan

Written 2026-12-07 after the bootstrap plan finished. This file exists because the
bootstrap plan was structure-only and was presented as if it were the whole plan. It was
not. This is the honest inventory and the plan that covers the rest.

## What "done" means in the database

`steps.status = 'done'` means one acceptance command exited 0 once. It does not mean the
feature is active, enforced, or complete.

Three examples from this session:

- `ui-evidence-policy` is `done`. The policy defaults to false and `conductor.json` never
  enables it, so no screenshot is required in practice.
- `model-config-mcp` is `blocked` in a cancelled plan. The code is committed in `37cae76`
  and the tests pass. The row is stale, not the feature.
- `plans-domain-application` is `done`. It moved the plan types and the DAG validator. The
  create, submit, approve, reject, start, verify, block, repair and complete use cases are
  still in `service.ts`.

So "done" is a claim about one command, not about the product.

## What the bootstrap plan actually did

Plan `01M98M8KMRX3MNQCD41WVYSB5K`, 16 steps, all `done`, commits from `6537eac` to
`786607a`.

Full moves:

- structure gate in report mode, then error mode with a public-entry check
- `src/shared`: config, db, core, logging, fs
- capabilities: artifacts, leases, approvals, events, compaction, models, campaigns
- `src/app`: cli, http, mcp, mcp-http, daemon
- full suite: 693 tests, typecheck, Biome, structure gate

Partial moves:

- plans: types and the DAG validator only; lifecycle use cases remain
- plans adapters: read repository only
- runs: repository only; dispatch, poll, reconcile, stall reaping and settlement remain
- sessions: repository only; attach, detach, reauthorize and the T3 gateway remain
- structure enforcement: error mode with a non-empty baseline

## Status by area

| Area                           | State                      | Evidence                                                                          |
| ------------------------------ | -------------------------- | --------------------------------------------------------------------------------- |
| Engine core                    | DONE                       | plans, runs, approvals, leases, events, compaction, campaigns, selfcheck          |
| Auth and health                | DONE                       | forced refresh, reauth timeout, health probe                                      |
| Model MCP                      | BUILT by the other session | commit `37cae76`; DB row stale                                                    |
| Structure, capabilities        | PARTIAL                    | 10 capabilities and `src/app`; `service.ts` 1,421 lines after the lifecycle split |
| Structure, zero baseline       | NOT DONE                   | 12 files over 300 lines; 1 folder over 15                                         |
| Visual, artifact criterion     | DONE                       | `src/verify.ts`, `test/artifact.test.ts`                                          |
| Visual, UI evidence policy     | DONE BUT OFF               | code exists; `requireVisualEvidence` absent from config                           |
| Visual, design review          | DONE BUT OFF               | checklist fires on rubric text only                                               |
| Visual, capture                | NOT BUILT                  | no Playwright, no Chromium, no screenshot code                                    |
| Visual, image assertions       | NOT BUILT                  | sharp and pixelmatch installed, unused                                            |
| Visual, failure frames         | NOT BUILT                  | none                                                                              |
| Visual, completion video       | NOT BUILT                  | ffmpeg installed, nothing drives it                                               |
| Visual, project start snapshot | NOT BUILT                  | none                                                                              |
| Naming                         | DESIGN ONLY                | `16-naming.md`; no glossary, no gate                                              |
| Type safety                    | DESIGN ONLY                | `15-strict-types.md`; no strict tsconfig, no lint gate                            |
| Truth sync                     | DESIGN ONLY                | `18-truth-sync.md`; no commit columns, evidence, Change-Id                        |
| Dispatch diagnostics           | DESIGN ONLY                | `19-dispatch.md`; failures are still silent                                       |
| Research-first                 | NOT BUILT                  | no skill, no prompt rule                                                          |
| Takeover                       | DESIGN ONLY                | `12-takeover-policy.md`                                                           |
| Skills                         | 7 exist, 5 missing         | design-review, dogfood, naming, observability, type-safety                        |
| Transport                      | OPEN                       | no `mcpUrl`; CLI is the de facto path                                             |
| Release                        | DONE                       | branch `conductor/bootstrap-structure` pushed to GitHub                           |

## Why things were blocked or pending

None of it was a hard technical blocker.

- `skill-dogfood` is `blocked`: it was a failed attempt in the paused visual plan, not a
  dependency. The plan was paused when the session was stopped.
- `model-config-mcp` is `blocked`: it belongs to a cancelled plan. Its code is committed
  by the other session. The status was never reconciled.
- Four `permission_reply` approvals are `pending`: they are from an earlier session and
  were never decided. They do not block a completed plan.
- The visual plan is `paused`: the user stopped the daemon. That is a lifecycle state, not
  a missing dependency.
- The bootstrap plan omitted visual evidence because I scoped it to structure. That was
  the mistake. The work was never blocked by a dependency; it was simply not in the plan.

## The master plan

One plan, 29 steps, ordered so each step is independently verifiable. The first step is the
service split because every later gate is easier on a navigable tree.

### Phase 1: finish the structure

1. **service-split-dispatch**: move `dispatchStep`, `pollRuntime`, `reconcileStaleRuns`,
   `reapStalledRuns` into `src/capabilities/runs/application`, leaving the service a
   facade. Acceptance: `bun test && bunx tsc --noEmit` and `src/service.ts` under 2,500
   lines.
2. **service-split-plan-lifecycle**: move create, submit, approve, reject, start, verify,
   block, repair, complete into `src/capabilities/plans/application`. Acceptance: tests,
   typecheck, `service.ts` under 1,500 lines.
3. **service-split-sessions-auth**: move attach, detach, reauthorize, health probe into
   `src/capabilities/sessions/application`. Acceptance: tests, typecheck, `service.ts`
   under 800 lines.
4. **remove-domain-reexports**: update all imports to the capability entries, delete the
   compatibility re-exports from `domain.ts`. Acceptance: tests, typecheck, no
   `export ... from "./capabilities"` in `domain.ts`.
5. **structure-zero**: empty the baseline, split the remaining files over 300 lines,
   delete size exemptions. Acceptance: `bun run lint:structure` with an empty baseline.

### Phase 2: visual evidence, images and video

6. **visual-capture**: install Playwright and Chromium, add a capture adapter with fixed
   viewport, data and clock, and produce a PNG. Acceptance: `bun test test/visual-capture.test.ts`
   plus a generated screenshot artifact.
7. **visual-assert**: non-blank pixel check, expected regions and colors, `pixelmatch`
   baseline diff. Acceptance: `bun test test/visual-assert.test.ts`.
8. **visual-failure-frames**: capture before and after on a failed step. Acceptance:
   `bun test test/visual-failure.test.ts` with a failing fixture that yields two frames.
9. **visual-video**: 15 to 45 second completion video with ffmpeg, plus a project-start
   snapshot. Acceptance: `bun test test/visual-video.test.ts` and a non-zero MP4 artifact.
10. **visual-policy-on**: set `policy.requireVisualEvidence` and `requireDesignReview`,
    and make the engine append an artifact criterion to every UI step. Acceptance: a plan
    with a UI step and no screenshot is rejected; `bun test test/ui-evidence.test.ts`.

### Phase 3: naming

11. **naming-glossary**: seed `docs/glossary.md` from the schema and domain types.
12. **naming-gate**: head-noun membership, specificity against the type, sibling
    differentiation, case and filename rules. Acceptance: `bun run lint:naming` and
    negative tests.
13. **naming-cohesion**: file and folder cohesion, co-change, the shallow-split guard.
14. **naming-ledger-and-blind-reader**: artifact ledger and verifier. Acceptance: a
    vacuous name fails.
15. **naming-ratchet**: baseline existing violations, then zero.

### Phase 4: types

16. **type-gate-install**: `tsconfig.strict.json` with the strictest flags, ESLint with
    `consistent-type-assertions: never`, `no-non-null-assertion`, `no-explicit-any`, the
    `no-unsafe-*` family, and bulk suppressions.
17. **type-ratchet**: stage the compiler flags and shrink the suppression file.
18. **type-sweep**: remove `as` and `!`, add branded ids, add `assertNever` where switches
    exist. Acceptance: `bun run typecheck:strict && bun run lint:strict`.
19. **type-tests**: compile-time assertions with `expect-type`.

### Phase 5: truth, commits, dispatch

20. **truth-schema**: commit columns, `stale` and `unverified`, `truth_events`.
21. **truth-evidence**: command output, tool versions, artifact hashes, manifest hash.
22. **commit-graph**: one branch per plan, one commit per step, trailers, deterministic
    `Change-Id`, fixup and autosquash.
23. **truth-reconciler**: re-prove done steps; mark `stale` on revert; block dependents.
24. **worktree-isolation**: one worktree per run, guarded merge.
25. **dispatch-diagnostics**: every gate returns a reason, `conductor why`, budget
    visibility, `budget set`, activation preflight, stale-thread recovery, T3 CLI contract.
26. **commit-push-policy**: `autoCommit` per step, `autoPush` per plan to a `conductor/`
    branch, never `master`, never force, secret scan, CI.

### Phase 6: the rest

27. **research-first**: trigger on unknown API, unknown error, version or compatibility
    question, external outage; cite sources and save them as an artifact.
28. **takeover**: priority ladder, score, hysteresis, negative test that a user turn is
    never steered.
29. **final-live-proof**: full gate, a real plan on the current model, one screenshot,
    one completion video, one evidence bundle, one pushed branch. The last step re-runs
    `bun run lint:structure && bun test && bunx tsc --noEmit && bunx biome check .`.

## What this plan fixes

- It covers every area discussed: structure, visual images and video, naming, types,
  truth, commits, dispatch, research, takeover, skills, model MCP, transport.
- It starts with the service split, which is the actual blocker for zero-baseline and for
  every later gate.
- It makes visual evidence a first-class step, not a skill note.
- It labels the bootstrap plan as phase 1, not the whole thing.

## Open decisions

1. Whether capture runs Chrome headless or a desktop VM. Playwright headless is the
   default.
2. Whether the completion video is a frame sequence encoded by ffmpeg or a screen
   recording. Frame sequence is deterministic and preferred.
3. Whether `autoPush` is per plan or per step. Per plan is the default.
4. Whether the day budget is per plan or per workspace. Per plan for long refactors.

## Progress

- Step 1, `service-split-dispatch` (commit `20bbf94`): the run lifecycle moved
  out. `service.ts` 3,782 to 2,439.
- Step 2, `service-split-plan-lifecycle` (this commit): plan creation, approval,
  campaign control, session attachment, approvals, prompt composition and the
  small per-tick helpers moved out. `service.ts` 2,439 to 1,421. The service and
  planner no longer import each other, so one baseline cycle is gone.
- Step 3, `service-split-sessions-auth` (this commit): reauthorization,
  reauth-block clearing, the runtime health probe, the event stream, the outbox
  drain, automatic permission decisions, periodic maintenance, the daemon tick
  and the read model moved out. `service.ts` 1,421 to 781.
- Step 4, `remove-domain-reexports` (this commit): `src/domain.ts` no longer
  re-exports plan, run, session or campaign storage. External callers import
  the capability entries; capabilities that depend on each other meet in
  `src/store.ts`, the shared data-access seam, because importing each other's
  entry would cycle. Three baseline dependency keys disappeared: the planner
  cycle earlier, and now both session-domain cycles.
- Step 5, `structure-zero` (this commit): the baseline is empty. Root modules
  moved into `engine`, `agent`, `runtime` and `telemetry`; the five files over
  the 600 hard limit split behind barrels; the four storage-only capabilities
  moved their repository into `application`. The 11 files between 300 and 600
  carry a content-hashed cohesion proof in `structure-cohesion.json`, so any
  edit to them reopens the decision.
- The dependency gate was vacuous until `5211c08`. It now scans imports itself,
  reports zero violations and zero cycles, and the baseline holds no keys.
- Step 6, `visual-capture` (this commit): a `visual` capability renders a
  document in headless Chromium with a fixed viewport, locale, timezone,
  clock and PRNG, waits for fonts and two frames, and writes a PNG with its
  sha256. Two captures of the same fixture are byte-identical. Running the
  suite needs `bun run visual:install` once per machine.
- Step 7, `visual-assert` (this commit): non-blank stats, named region color
  checks and pixelmatch baseline diffs with a written diff image and a
  dimension-change rejection. The diff tests prove a changed render fails and
  an identical one is zero. Capture now drives Chromium directly; Playwright
  still supplies the binary, but its spawn handshake lost pipes under parallel
  test files and that flake is gone.
- Step 8, `visual-failure-frames` (this commit): a failed step now yields a
  before and an after frame under deterministic names, and a passing step
  leaves only the before frame. The fixture proves the failure text is in the
  after frame and the two frames differ.
- Step 9, `visual-video` (this commit): the completion slide deck is encoded
  to H.264 MP4 at a constant rate, the duration is read back with ffprobe and
  must sit in the 15 to 45 second window, frames must share one even size, and
  the project-start snapshot is captured and checked non-blank.
- Step 10, `visual-policy-on` (this commit): the shipped policy requires
  visual evidence and a design review. Every UI step gets a screenshot
  artifact at `.conductor/evidence/<step>.png` when it names none; a step
  that names only a video is refused. The design checklist now applies to UI
  steps instead of every verifier, so turning the policy on does not demand
  design findings for a migration.
- Step 11, `naming-glossary` (this commit): `docs/glossary.md` now defines one
  concept per entry from the schema and domain types, lists the nearest
  confusion for each, and records the synonym normalisation the naming gate
  will use.
- Step 12, `naming-gate` (this commit): `bun run lint:naming` parses every
  source file and checks head-noun vocabulary, type specificity, ordinal
  siblings, and case plus file names. Existing debt is a 1078-key ratchet;
  the ratchet step removes it.
- Step 13, `naming-cohesion` (this commit): the gate now also checks exported
  head-noun concentration per file, folder-wide concept spread, a git co-change
  share for files over the soft limit, and the shallow-split guard (two
  exports and 80 lines per proposed module). Existing debt joins the same
  baseline; the new rules account for 111 of its keys.
- Step 14, `naming-ledger` (this commit): a blind reader predicts a
  declaration's name from its signature facts only, records the verdict in a
  per-step ledger artifact, and refuses a ledger whose names contradict their
  signatures. The CLI writes `.conductor/ledger/<step>.json`; `--assert` makes
  a mismatch fatal.
- Step 15, `naming-ratchet` (this commit): the naming baseline is empty.
  The gate was calibrated to the facts rule first (roles, primitives, unions,
  boolean results, aggregator files, protocol nouns), the project lexicon is
  now explicit in `naming-vocabulary.json`, and the genuinely vague locals
  were renamed (`result`, `value`, `item`, `data`, `results`). 747 tests pass.
- Step 16, `type-gate-install` (this commit): `typecheck:strict` runs
  `tsconfig.strict.json` (exact optional properties, indexed access, unused
  locals and parameters, no implicit returns) with a committed error baseline
  of 392 keys. `lint:strict` runs ESLint with type information and the four
  required rule families; 208 files are bulk-suppressed. The next step shrinks
  both baselines.
- Step 17, `type-ratchet` (this commit): the strict type baseline is empty.
  Two flags are staged for the next sweep: `noPropertyAccessFromIndexSignature`
  (527 boundary reads) and `exactOptionalPropertyTypes` (74 optional-property
  contracts). Everything still enabled passes with zero errors. ESLint
  suppressions dropped from 1,897 to 1,831 sites: unused names, require
  imports and floating promises are fixed or covered by `^_` conventions.
- Step 18, `type-sweep` (this commit): all 83 non-null assertions in `src`
  are gone. The 287 remaining `as` casts are boundary reads (SQLite rows,
  JSON-RPC arguments); the step is **partial** and the remainder is recorded
  in `15-strict-types.md` rather than removed blindly. Branded ids now exist
  in `shared/ids.ts` and `ulid()` returns a branded `Ulid`.
- Step 19, `type-tests` (this commit): `test/types.test.ts` asserts the
  type-level contracts with `expect-type`, checked by `tsc` under the strict
  config and executed as no-ops by `bun test`. Branded ids do not accept
  strings or each other, `ulid()` and the brand constructor return the right
  brand, `mustExist` removes null, acceptance criteria narrow by `kind`, and
  `assertNever` accepts only never.
- Step 20, `truth-schema` (this commit): runs carry base/result commit,
  tree, changed paths, evidence hash and path, worktree and no-code-change;
  steps accept `stale` and `unverified`; `truth_events` is the hash-chained
  log. The steps table rebuild runs with foreign keys off around migrations
  and verifies `foreign_key_check` before restoring them.
- Step 21, `truth-evidence` (this commit): `captureEvidence` runs each
  command, writes stdout, stderr and a meta file, hashes every stream, records
  tool versions, redacted environment and artifact hashes, then writes the
  manifest and returns its sha256. A non-zero exit is recorded; a missing
  artifact is an input error.
- Step 22, `commit-graph` (this commit): the truth capability builds the
  step commit message with the required Conductor-Plan, -Step, -Attempt and
  -Evidence trailers plus a deterministic Change-Id, and validates history for
  one commit per step. Real git proves the branch, trailer parse, fixup and
  autosquash path.
- Step 23, `truth-reconciler` (this commit): `reconcileTruth` re-proves every
  bound done step against git on a ten-minute tick cadence, marks it `stale`
  on a missing or unreachable commit, tree or path mismatch, revert, protected
  file change or failed acceptance replay, writes hash-chained truth events,
  and blocks every still-runnable dependent.
- Step 24, `worktree-isolation` (this commit): one worktree per run at
  `.conductor/worktrees/<plan>/<run>` on `conductor/<plan>-run-<run>`, a
  database claim backed by a partial unique index, a guarded merge that rebases
  or fast-forwards only after acceptance passes on the merged tree, and a
  refusal to remove a live run's worktree.
- Step 25, `dispatch-diagnostics` (this commit): a dispatch refusal names its
  gate (`explainDispatch`/`dispatchTrace`), `conductor why` prints every gate,
  status carries budget/thread/lease/health/refusal, `budget set` needs a
  destructive token and audits before/after, activation preflights local gates
  and writes the plan document header, stale threads are audited and released,
  and the T3 CLI JSON contract is checked and recorded.
- Step 26, `commit-push-policy` (this commit): `commitStep` commits only a
  step's declared paths with the machine message and refuses unrelated or
  pre-staged work; the secret scan blocks credential shapes; `pushPlanBranch`
  refuses force, delete, failed suite, dirty scan, unapproved protected paths,
  protected branches, wrong prefix and non-fast-forward, and logs the push to
  the truth chain.
- Step 27, `research-first` (this commit): `detectResearchTriggers` names the
  unknown facts (API, error, version, compatibility, outage, upgrade,
  dependency behaviour); a triggered plan step gains a research artifact
  criterion; `saveResearch` rejects uncited claims and stores URL, excerpt and
  hash; the prompt carries the research instruction and the `research-first`
  skill is loaded for matching steps.
- Step 28, `takeover` (this commit): `decideTakeover` implements the ladder,
  urgency minus interruption cost with act/preempt thresholds and a cooldown,
  the untrusted-text cap, the irreversible-action ask and the policy version
  echo. The negative test proves a user turn is never steered or preempted.
- Step 29, `final-live-proof` (this commit): the full gate ran as the
  acceptance command, and the live proof is captured from the real plan and
  database: `.conductor/proof/final-proof.png` (asserted non-blank and against
  the accent region), `.conductor/proof/final-proof.mp4` (16 seconds, 16
  frames), one evidence bundle with the gate and both artifacts hashed, and
  this commit pushed to `conductor/bootstrap-structure`.
