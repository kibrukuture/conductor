# Conductor: feature ledger and verified state

This is the handover file. It records every feature we decided Conductor should have,
whether the code actually has it, and the evidence. Written 2026-12-07 by reading the
codebase while another session was editing it. Re-verify a line before trusting it if
the tree has moved.

Purpose of Conductor: a durable orchestration engine beside a coding-agent runtime. It
owns long-running plans, drives them one step at a time, verifies each step, and reacts
to external events across many sessions and workspaces.

## Status tags

| Tag               | Meaning                                                                  |
| ----------------- | ------------------------------------------------------------------------ |
| REAL              | Code exists and a test passes, verified in this session                  |
| REAL, OFF         | Code exists and passes, but disabled in `conductor.json`                 |
| REAL, UNCOMMITTED | Exists only in the working tree, a reset erases it                       |
| INERT             | Code exists, but its required input is absent, so the path can never run |
| PARTIAL           | Some of it exists, not the whole behaviour                               |
| NOT BUILT         | No code at all                                                           |
| DESIGN ONLY       | Written design, no code                                                  |
| UNVERIFIED        | Not checked in this audit, do not assume either way                      |

## The database lies in three ways

`steps.status = 'done'` means an acceptance command exited 0, not that the behaviour is
active. The three failures seen in this repo:

1. Built but switched off. The feature passes tests and `conductor.json` never enables it.
2. Built but uncommitted. Real code sitting in `git diff`.
3. Built but inert. The code path needs config that is not present.

## Non-negotiables

These are constraints, not features. They must hold in every change.

- Never queue prompts. A step starts only after the previous one finished and verified.
  A failed turn is never built upon.
- No duct tape. No hand-patching SQLite state. Fix the root cause.
- Every state transition is a guarded SQL update. Every external effect is idempotent by
  a stable key.
- Acceptance must run something real. A grep is not acceptance.
- No `any`. `unknown` only at a boundary, narrowed in the same function.
- Conductor is its own repo and its own repo of truth. The Vela toy language never appears
  in Conductor, in code, policy, skills or docs.
- Drive T3 Code directly through an MCP server. Mirai is dropped.
- Research before changing behaviour: web, docs, GitHub, primary sources.
- Screenshots for agents. Video for the owner. Failure frames always.

## 1. Plan engine

| Feature                                        | Status    | Evidence                                                                                                                              |
| ---------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Versioned plans, steps, DAG with `dependsOn`   | REAL      | `src/domain.ts`, plan tables, `test/plans*.test.ts`                                                                                   |
| Plan document plus executable steps            | REAL      | `.conductor/plans/*.md`, `createPlan`                                                                                                 |
| Idle-gated dispatch, no queue                  | REAL      | Queue mode removed in `705ceb4`. `src/runtime.ts:33` still accepts `sendMode: "queue"` as a transport option, not the dispatch queue. |
| Failed step blocks the plan and its dependents | REAL      | `policy.blockPlanOnBlockedStep`, hardened in `705ceb4`                                                                                |
| Step retries with attempt budget               | REAL      | `max_attempts`, selfcheck `attempt budgets`                                                                                           |
| Escalation to a stronger model once            | REAL      | `policy.escalation`, `src/service.ts:2040`                                                                                            |
| Repair batch on a blocked step                 | REAL      | campaign planner, `test/campaign*`                                                                                                    |
| Subtask planning from tasks                    | REAL      | `policy.autoPlanFromTasks`                                                                                                            |
| Plan submit and approval                       | REAL      | `POST /plans/{id}/submit`, `conductor_plan_approve` needs a pending approval                                                          |
| Rematerialize a lost runtime session           | REAL, OFF | `policy.rematerializeSession` defaults false                                                                                          |

## 2. Acceptance and verification

| Feature                                                                    | Status    | Evidence                                                                      |
| -------------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------------- |
| Command, file, artifact, model criteria                                    | REAL      | `src/verify.ts` discriminated union                                           |
| Artifact criterion: exists, minBytes, sha256, mustChange, path containment | REAL      | `src/verify.ts:171`, `test/artifact.test.ts` 17 tests pass across three files |
| `weak_artifact` lint                                                       | REAL      | `src/acceptance.ts:52`                                                        |
| Strong acceptance policy                                                   | REAL, OFF | `policy.requireStrongAcceptance` defaults false, not set in `conductor.json`  |
| Independent verifier child per step                                        | REAL      | verifier prompt, verdict file, `test/design-review.test.ts`                   |
| Verdict must be a file the engine checks                                   | REAL      | verdict command reads `.conductor/verdicts/<step>.json`                       |
| Negative cases in acceptance                                               | PRACTICE  | Required by `conductor-plan` skill, not enforced by code                      |

## 3. Visual evidence

| Feature                                            | Status         | Evidence                                                                                                               |
| -------------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Screenshot artifact required for a UI step         | REAL, OFF      | `src/service.ts:1086`, `test/ui-evidence.test.ts`. Policy false in `conductor.json`.                                   |
| UI detection is generic, no test-workload surfaces | REAL           | `ui/`, `desktop/`, `web/`, `.tsx`, `.jsx`, `.html`, `.css`, `.scss`. `.vela` deliberately excluded, fixed in `397facc` |
| Real renderer for capture                          | NOT BUILT      | `playwright`, `pixelmatch`, `ffmpeg` appear only in `package.json`, used nowhere in `src/`, `bench/` or `test/`        |
| Non-blank pixel assertion and expected regions     | PARTIAL        | `sharp` and `pixelmatch` installed, no capture or assertion code exists                                                |
| Baseline diff per page                             | NOT BUILT      | No baseline store                                                                                                      |
| Short video at plan completion                     | NOT BUILT      | `ffmpeg` installed, nothing drives it                                                                                  |
| Failure frames before and after                    | NOT BUILT      | No failure capture hook                                                                                                |
| Deterministic renders: fixed viewport, data, clock | NOT BUILT      | No renderer to make deterministic yet                                                                                  |
| Video for the owner, screenshot for the agent      | REAL as policy | `skills/visual-proof/SKILL.md`. No engine enforcement of video.                                                        |

## 4. Design review

| Feature                                                                                           | Status    | Evidence                                                                 |
| ------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------ |
| Checklist: hierarchy, spacing, typography, contrast, empty, loading, error, accessibility, motion | REAL      | `src/compaction.ts:38` `DESIGN_SECTIONS`                                 |
| Trigger on rubric text                                                                            | REAL      | `designReviewSections` regex at `src/compaction.ts:51`                   |
| Force on every verifier via policy                                                                | REAL, OFF | `policy.requireDesignReview` defaults false, not set in `conductor.json` |
| Verdict fails when a section is missing                                                           | REAL      | verdict command at `src/service.ts:2789`                                 |
| Design review skill                                                                               | NOT BUILT | `skills/design-review/` absent                                           |

## 5. Skills

Existing and loading (7):

- `campaign-operations`
- `compaction`
- `conductor-plan`
- `repo-structure`
- `sqlite-migrations`
- `typescript-strict`
- `visual-proof`

Missing, all NOT BUILT:

| Skill                      | Content it must carry                                                                                                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `design-review`            | How to judge hierarchy, spacing scale, typography, contrast, empty/loading/error states, accessibility and motion. Not just that it renders.                                                                                                                   |
| `dogfood`                  | Drive the product before claiming it works. Enumerate every surface: CLI, API, UI, error paths. Report what was exercised, not what was read. An unexercised surface is unproven. A passing unit test is not a substitute for running the thing.               |
| `naming-and-structure`     | Feature-first layout, one public entry per feature, no premature extraction, `feature.layer.ts` naming, one concept per file, delete dead code, docs live with the thing.                                                                                      |
| `observability-for-agents` | What an agent must emit so a failure is diagnosable without a human watching: structured logs, audit rows, stable error codes, artifacts.                                                                                                                      |
| `type-safety`              | The deep version. No `any`, no `as` outside boundary parsers, no `!`, no `enum`, no `namespace`, no default exports. Discriminated unions, `assertNever` exhaustiveness, branded ids, parse at the boundary, `readonly`, copies from public APIs, typed tests. |

A skill is advisory. `naming-and-structure` explains the convention, but the enforcement is
`bun run lint:naming` (head-noun facts, specificity, siblings, cohesion, synonyms) and
`bun run lint:structure` (capability slices, public entries, inward-only edges, cycles,
size), plus the naming ledger, the structure ledger, the blind reader and the blind tree
reader. A skill alone is the AGENTS.md failure mode.

## 6. Type system, actual state of the code

Measured 2026-12-07 with ripgrep and `tsc`:

| Requirement                              | Status    | Evidence                                                                                                                                                       |
| ---------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `strict` on, no `any`                    | PARTIAL   | 7 explicit `any` remain, e.g. `src/routing.ts:119`                                                                                                             |
| No `as` outside boundary parsers         | NOT MET   | 308 raw `as`, 10 of them `as const`, so 298 assertions                                                                                                         |
| No non-null assertions                   | NOT MET   | 76 `!` assertions                                                                                                                                              |
| `assertNever` on every exhaustive switch | NOT MET   | `assertNever` appears once in `src/`                                                                                                                           |
| Branded ids                              | NOT BUILT | No `readonly kind` brand type exists                                                                                                                           |
| Parse at boundaries                      | PARTIAL   | MCP and config parsers exist, not uniformly applied                                                                                                            |
| Codebase-wide enforcement                | NOT BUILT | No lint rule or type test for `as`, `!`, `enum`, default exports                                                                                               |
| Full strictest compiler flags            | FAILING   | 571 `error TS` lines under `exactOptionalPropertyTypes`, `noUnused*`, `noImplicitReturns`, `noPropertyAccessFromIndexSignature`, `allowUnreachableCode: false` |
| `enum`, `namespace`, default exports     | CLEAN     | 0 found, so `erasableSyntaxOnly` is free to turn on                                                                                                            |

This is the largest honesty gap in the repo: the rules exist in a skill and in the
operating manual, but the code violates them at scale. The skill alone will not fix it.

Design, tooling decision, ratchet and rewrite plan: `docs/conductor/15-strict-types.md`.

## 6b. Naming

Measured 2026-12-07: 82 generic declarations (`data`, `result`, `value`, `item`, `temp`,
`res`, `obj`, `arr`, `str`, `num`, `cb`, `info`, `payload`), 87 generic parameters, 18
vague function names. `src/service.ts` is 3,768 lines with 100 public methods, which is
the file-level version of the same problem.

Design: `docs/conductor/16-naming.md`. The instrument is not a word blacklist. A name must
equal the set of distinguishing facts about the declaration: every word needs a witness in
the type, initializer, guard, unit or container (no filler), and every distinguishing fact
needs a word (no vague short names). Unsupported words and missing facts are printed with
the expected name, so the fix is mechanical. On top: the Cohesion Test for files and
folders, and a blind-reader verifier that predicts each name's meaning from signatures
alone.

Empirical backing: Lawrie 2006/2007 (full words beat abbreviations, extraneous affixes
hurt), Schankin 2018 (descriptive names, 14% faster defect finding), Host 2009 (names that
contradict the implementation), Arnaoudova 2016 (17 linguistic antipatterns), Wang 2023
(naming changes LLM analysis accuracy), and Silva 2025 (LLM identifier agreement 27/168
Python, 22/152 Java). The evidence forces five exceptions: single-letter loop indices,
glossary abbreviations, verb/body agreement, local synonyms, and no character-count rule.

Not built: no naming gate, no glossary, no naming ledger artifact, no blind-reader
verifier.

## 6c. Structure

Measured 2026-12-07: `src/` is flat, 38 files, no subdirectories. `src/index.ts` re-exports
the whole surface. `service.ts` is 3,775 lines, `domain.ts` 1,817, `runtime.ts` 1,005. No
dependency-cruiser config, no boundary rule, no folder test. The `repo-structure` skill is
advisory, so the flat tree survived.

Design: `docs/conductor/17-structure.md`. The tree is a hypothesis; the dependency graph
and the git history are the proof. Top level is capabilities, inside each capability the
layers are `domain`, `application` and `adapters` with inward-only edges, every capability
has one explicit public entry, `shared` needs two dependents, and the gate checks cycles,
ancestor imports, cross-capability internals, orphans, a two-tier size budget (300/600
source lines, 500/800 test, 20/30 public methods, 15/25 files per folder, depth 4/5) where
a soft breach needs a cohesion proof and a hard breach fails, plus folder breadth and
co-change. A blind tree reader answers "what does this system do and where would you add a
step type" from the tree alone. The doc also contains a full worked tree for sixteen capabilities, a
request trace through six modules, and the repository-root layout.

Built 2026-12-07: `src/shared`; capabilities `artifacts`, `leases`, `approvals`, `events`,
`plans`, `runs`, `sessions`, `compaction`, `models` and `campaigns`; delivery in
`src/app`; dependency-cruiser and eslint-plugin-boundaries installed; `scripts/structure.ts`
with report and error modes plus a public-entry check. The gate runs in error mode against
`structure-baseline.json`.

Outstanding: the baseline is not empty. 12 files are over 300 lines, led by `service.ts`
3,782, `domain.ts` 1,132, `runtime.ts` 1,016, `app/mcp.ts` 868 and `app/cli.ts` 650. One
folder is over 15 files. `domain.ts` still re-exports plan, run, session and campaign
types. Zero mode needs a dedicated service split and the removal of those re-exports. No
blind tree reader yet.

## 6d. Truth sync

The database and git are not linked. Observed 2026-12-07: `model-config-mcp` is `blocked`
in the database while its code exists in the working tree; the `subq-window` message said
done while the row says `cancelled`; `compaction-gate` was `done` while uncommitted; 29
files are dirty. `steps` and `runs` have no commit, tree, evidence or worktree columns, so
`done` means "an acceptance command exited 0 once", not "this commit proves it".

Design: `docs/conductor/18-truth-sync.md`. A step is done only if the database can
re-prove it from git and evidence. Every result is a chain: step -> run -> `base_commit` ->
`result_commit` -> `result_tree` -> changed paths -> evidence manifest -> artifacts. A
hash-chained `truth_events` log makes hand edits visible. A reconciler re-proves `done`
rows on every tick and marks `stale` when the commit is unreachable, the tree moved, or the
acceptance no longer passes. One worktree per run removes the concurrent-writer problem.
The engine response carries the row's status, not the agent's prose. The commit graph is
the plan DAG: one branch per plan, one commit per step, required `Conductor-*` trailers,
and a stable `Change-Id` so a rebase or autosquash does not orphan the truth chain. Commit
and push are separate gates: `autoCommit` per verified step, `autoPush` per plan to a
`conductor/` branch, never to `master`, never forced, and every push is recorded in the
truth log.

Not built: no commit columns, no evidence bundle, no truth log, no reconciler, no `stale`
status, no worktree isolation.

## 6e. Dispatch diagnostics

Observed 2026-12-07: the plan was active, the step `ready`, the session attached and the
daemon running, and nothing dispatched for four minutes. The day budget was
`max_attempts 40, used_attempts 40`. Every tick failed `checkBudget`, wrote
`budget.exhausted` to the outbox, and returned false silently. `conductor status` showed
`ready_steps: 1` and nothing about the budget. The budget was topped up to 200 with an
audit row, which unblocked dispatch.

Design: `docs/conductor/19-dispatch.md`. Every dispatch gate returns a reason instead of a
bare false. `conductor status` shows budget, thread status, runtime health and lease.
`conductor why <step>` names the exact gate. `conductor budget set` changes the budget with
an approval token and an audit row. Plan activation runs a preflight and records
`plan.dispatch_blocked`. A thread stuck in `running` becomes `stale` and is reaped. The T3
CLI JSON contract is checked in selfcheck.

Not built: no dispatch reasons, no budget visibility, no `why` command, no preflight, no
stale-thread recovery, no CLI contract check.

## 7. Observability for agents

| Feature                                  | Status    | Evidence                                                                                                                                                                                                       |
| ---------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Audit log for every transition           | REAL      | `audit()` calls throughout `src/service.ts`                                                                                                                                                                    |
| Event tape                               | REAL      | `events` table, `readTape`                                                                                                                                                                                     |
| Run metrics and token settlement         | REAL      | `settleRunUsage`, `ctp` counters, `metrics` config                                                                                                                                                             |
| Stable typed error codes                 | REAL      | `ConductorError` with codes such as `policy_denied`, `not_found`, `conflict`                                                                                                                                   |
| Self-check with 11 checks                | REAL      | `src/selfcheck.ts`: database integrity, daemon lock, leases, in-flight runs, orphaned steps, blocked plans with ready work, stale planning requests, approvals, outbox locks, model cooldowns, attempt budgets |
| Prompt body redaction                    | REAL      | `logging.redactPromptBodies`                                                                                                                                                                                   |
| A skill that teaches agents what to emit | NOT BUILT | `skills/observability-for-agents/` absent                                                                                                                                                                      |

## 8. Dogfooding

| Feature                                        | Status    | Evidence                        |
| ---------------------------------------------- | --------- | ------------------------------- |
| A rule that an unexercised surface is unproven | NOT BUILT | No skill, no prompt line        |
| Surface enumeration in the step prompt         | NOT BUILT | Not in `composePrompt`          |
| A recorded list of surfaces exercised per plan | NOT BUILT | No artifact or audit row for it |

## 9. Model configuration through MCP

| Feature                                      | Status            | Evidence                                                                                                                                       |
| -------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `conductor_models_get`                       | PARTIAL           | Returns roles plus health, not the live catalog with labels, context limits and variants (`src/mcp.ts:534`)                                    |
| `conductor_models_validate`                  | NOT BUILT         | No tool                                                                                                                                        |
| `conductor_models_catalog`                   | NOT BUILT         | No tool                                                                                                                                        |
| `conductor_models_set` persists to disk      | NOT BUILT         | `setRoleModels` mutates memory only (`src/service.ts:2089`); only the CLI writes `conductor.json` via `writeRoleModels` (`src/routing.ts:118`) |
| Set changes `runtime.t3code.model`           | NOT BUILT         | Two separate fields, MCP touches one                                                                                                           |
| Atomic write: temp, fsync, rename            | PARTIAL           | `writeRoleModels` uses plain `writeFileSync`, not atomic                                                                                       |
| `models.changed` audit with before and after | NOT BUILT         | No such audit event                                                                                                                            |
| Validate variant against the catalog         | NOT BUILT         | Parses `#variant` but does not check the model offers it                                                                                       |
| Refuse SubQ unless explicitly allowed        | NOT BUILT         | No guard                                                                                                                                       |
| No hard-coded model list                     | NOT MET           | `src/mcp.ts:524` example, 11 files under `bench/` and `demo/`                                                                                  |
| Engine default model                         | CORRECT BY DESIGN | `src/config.ts:188` has empty role lists, nothing baked in                                                                                     |
| Live model location                          | FACT              | `conductor.json` lines 10, 20, 23, 26                                                                                                          |

## 10. Auth and transport

| Feature                                   | Status         | Evidence                                                            |
| ----------------------------------------- | -------------- | ------------------------------------------------------------------- |
| One forced refresh on a 401               | REAL           | `src/oauth.ts:309`, `src/mcp-http.ts:136`                           |
| Re-init a stale MCP session               | REAL           | `src/mcp-http.ts`                                                   |
| Single auto-reauth consent flow           | REAL but INERT | `src/service.ts:3333` returns false without `runtime.t3code.mcpUrl` |
| Reauth timeout from config                | REAL           | `auth.reauthTimeoutMs`                                              |
| Health probe with backoff                 | REAL           | `src/service.ts:2541`, `src/health.ts`                              |
| Dispatch pause on unhealthy runtime       | REAL           | `4051436`                                                           |
| Then ask the human, only after the ladder | REAL           | approval stays pending on timeout                                   |
| Decide MCP URL or CLI-only                | OPEN           | `mcpUrl` removed from `conductor.json`; CLI is the de facto path    |

## 11. Runtime resilience

| Feature                                  | Status            | Evidence                                                                                                                         |
| ---------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Singleton daemon lock                    | REAL              | `src/selfcheck.ts:30`, `src/cli.ts:606`                                                                                          |
| Daemon supervisor plist                  | REAL, JUST LANDED | `deploy/com.conductor.daemon.plist` has absolute paths and no placeholder; `deploy/install-daemon.sh` appeared during this audit |
| Recover on every tick, not only at start | NOT VERIFIED      | Other session's plan step `recover-on-tick`                                                                                      |
| Stall detection from runtime activity    | NOT VERIFIED      | Other session's plan step `stall-activity`                                                                                       |
| Dead thread maps to `not_found`          | NOT BUILT         | No mapping for `Thread ... is no longer available`                                                                               |
| `createSession` on the CLI adapter       | NOT BUILT         | Other session's `reconnect-taxonomy`                                                                                             |
| Max run time and stall time caps         | REAL              | `daemon.maxRunMs`, `daemon.stallMs`                                                                                              |
| Disk space guard before dispatch         | REAL              | `daemon.minFreeBytes`                                                                                                            |

## 12. Compaction and context

| Feature                                        | Status            | Evidence                                                                                                       |
| ---------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------- |
| Mechanical projection, original tape kept      | REAL              | `src/compaction.ts`, `test/compaction.test.ts`                                                                 |
| Facts verbatim, data not instructions          | REAL              | `FACTS_HEADER`, prompt framing                                                                                 |
| Scored trigger over several signals            | REAL              | `decideCompaction`                                                                                             |
| Min fill, cooldown, hysteresis                 | REAL              | policy weights in `CompactionPolicy`                                                                           |
| Canary verification against the database       | REAL              | `test/compaction-canary.test.ts`, `compaction-canary-loop.test.ts`                                             |
| Checkpoint and re-injection of project rules   | REAL              | `compaction-reinject.test.ts`                                                                                  |
| Strategy selection and paired eval             | REAL              | `compaction-strategy.test.ts`, 992-case report in `compaction-results.md`                                      |
| Compaction on a runtime with no `contextUsage` | REAL, UNCOMMITTED | `fillUnknown` in `src/compaction.ts`, gate removed in `src/service.ts`; `test/compaction-t3.test.ts` untracked |
| Tape scoped per session                        | NOT BUILT         | `events` has no `session_id`                                                                                   |
| Canary loop wiring on T3                       | PARTIAL           | Tests exist, live wiring unproven                                                                              |
| Prompt budget 12k, profile deliberate          | REAL              | `conductor.json` `prompt`                                                                                      |
| Re-inject rules after every compaction         | REAL              | verified by `compaction-reinject.test.ts`                                                                      |

## 13. Database and performance

| Feature                                    | Status             | Evidence                                             |
| ------------------------------------------ | ------------------ | ---------------------------------------------------- |
| `bun:sqlite`, WAL, `FULL` durability       | REAL               | `src/db.ts`, `conductor.json`                        |
| `mmap_size` 256MB, `cache_size` about 20MB | REAL               | `src/db.ts`                                          |
| Payloads as files plus hashes              | REAL               | `artifacts` table, `runArtifact`                     |
| FTS5 search                                | REAL               | `conductor search`, schema                           |
| Guarded updates for every transition       | REAL by convention | `WHERE status = ...` updates across `src/service.ts` |
| Migration tests                            | REAL               | `test/migrations*`, `sqlite-migrations` skill        |
| No hand-patching state                     | PRACTICE           | Violations are forbidden, not detectable by code     |

## 14. Classifier

| Feature                            | Status     | Evidence                                                       |
| ---------------------------------- | ---------- | -------------------------------------------------------------- |
| Rule-based classifier, no LLM call | REAL       | `src/classifier.ts`                                            |
| Configurable thresholds            | REAL       | `classifier.askThreshold`, `proposeThreshold`, env overrides   |
| Threshold version recorded         | REAL       | `classifier.version = "rules-1"`                               |
| Reasons visible and testable       | UNVERIFIED | Need to read `src/classifier.ts` and its tests before claiming |
| Ask, propose and auto-plan routing | REAL       | `src/service.ts:812`                                           |

## 15. Approvals and permissions

| Feature                                         | Status   | Evidence                                                             |
| ----------------------------------------------- | -------- | -------------------------------------------------------------------- |
| Plan, permission and merge approvals            | REAL     | `approvals` config, `decide`                                         |
| Expiry per kind                                 | REAL     | `planExpiryMinutes`, `permissionExpiryMinutes`, `mergeExpiryMinutes` |
| Permission modes ask, safe, all                 | REAL     | `policy.permissionMode`                                              |
| No approval from MCP without a pending approval | REAL     | `conductor_plan_approve` requires one                                |
| Auto-accept plans                               | REAL, ON | `policy.autoAcceptPlans: true` in `conductor.json`                   |
| Notification sound on plan finish               | REAL     | `notifications.sound`                                                |

## 16. Cost and routing

| Feature                                | Status    | Evidence                             |
| -------------------------------------- | --------- | ------------------------------------ |
| Role catalogs with ordered fallbacks   | REAL      | `models.roles`                       |
| Cooldown on model failure              | REAL      | `model_health`, `recordModelFailure` |
| Cheapest-first execution option        | REAL      | `policy.preferCheapExecution`        |
| Per-model prices and budget settlement | REAL      | `models.prices`, `settleRunUsage`    |
| Mid-run model switch by the agent      | REAL      | `conductor_model_switch`             |
| Stale SubQ literals removed            | NOT BUILT | `bench/`, `demo/`, `src/mcp.ts:524`  |

## 17. Campaigns and supervision

| Feature                               | Status   | Evidence                                                         |
| ------------------------------------- | -------- | ---------------------------------------------------------------- |
| Campaign driver with a 48 hour budget | REAL     | `bench/campaign-day.ts`                                          |
| One database per campaign             | REAL     | `CAMPAIGN_DB`                                                    |
| Pidfile per database                  | REAL     | `.conductor/pids/`                                               |
| launchd supervisor for drivers        | REAL     | `deploy/com.conductor.campaigns.plist`, `campaign-supervisor.sh` |
| Two campaigns never drive one thread  | PRACTICE | Stated in the skill, not enforced                                |
| Repair batch when a step blocks       | REAL     | campaign planner                                                 |

## 18. Research-first instruction

| Feature                                                         | Status | Evidence                                                             |
| --------------------------------------------------------------- | ------ | -------------------------------------------------------------------- |
| Detect an unknown API, error, version or compatibility question | REAL   | `agent/research.ts`, `detectResearchTriggers`                        |
| Order the agent to research with its own tools                  | REAL   | `researchInstruction`, prompt context, `skills/research-first`       |
| Require citations and a saved source artifact                   | REAL   | `saveResearch`, artifact criterion `.conductor/research/<step>.json` |

Triggers encoded: unknown API, unknown error, version or compatibility question,
external outage, a library upgrade, a behaviour claim about a dependency. A triggered
step gains an artifact criterion; the record requires a URL and the excerpt that
supports the claim, and the prompt names the file to write.

## 19. Takeover policy

| Feature                                     | Status | Evidence                                   |
| ------------------------------------------- | ------ | ------------------------------------------ |
| Design document                             | REAL   | `docs/conductor/12-takeover-policy.md`     |
| Priority ladder                             | REAL   | `src/engine/takeover.ts`, `decideTakeover` |
| Score with hysteresis                       | REAL   | `scoreTakeover`, `PREEMPT_COOLDOWN_MS`     |
| Negative test: a user turn is never steered | REAL   | `test/takeover.test.ts`                    |

This is the largest item that is fully designed and completely unbuilt.

## 20. Deferred tooling

- Playwright plus Chromium for real browser captures. Install only when a web UI step needs it.
- ffmpeg video capture at plan completion.
- `pixelmatch` regression baselines per page.
- A capture hook that runs on failure, before and after.

## 21. Open decisions

1. Transport: restore `runtime.t3code.mcpUrl` so auto-reauth works, or delete the browser
   flow and declare CLI the only supported path.
2. Vela: permanently out of Conductor. Keep it out of every future regex and doc.
3. Whether the three policies (`requireVisualEvidence`, `requireStrongAcceptance`,
   `requireDesignReview`) should be on by default, or only for UI-heavy plans.
4. Whether selfcheck should repair the process state it finds, or only report it.

## 22. Handover order after the other session finishes

1. Enable the three policies in `conductor.json`, then re-run an existing plan and see
   what breaks. This is the cheapest real gain and it is currently decoration.
2. Five skills in this order: design-review, dogfood, naming-and-structure,
   observability-for-agents, type-safety last and deepest.
3. Naming gate, not just the skill: glossary, facts rule, specificity, siblings, cohesion,
   blind reader, ledger, then zero mode. `naming-and-structure` is the explanation;
   `lint:naming` is the enforcement.
4. Structure gate: capability map first, then capabilities, one public entry, inward-only
   layers, dependency-cruiser, boundary rules, size and co-change checks, blind tree
   reader, then zero mode. Split `service.ts` and `domain.ts` by capability as the first
   proof.
5. Truth sync: commit-bound done, evidence bundle, hash-chained truth log, reconciler
   with `stale`, worktree isolation, commit graph with a stable `Change-Id`, engine-owned
   responses. Backfill old `done` rows to `unverified` first.
6. Dispatch diagnostics: every gate returns a reason, `status` shows budget and thread
   state, `conductor why`, budget top-up with approval, activation preflight, stale-thread
   recovery, T3 CLI contract check.
7. Type-safety refactor across the codebase: remove `as` outside parsers, remove `!`,
   add branded ids, add `assertNever` where switches exist.
8. Visual capture: Playwright or the app's own renderer, non-blank assertion, baselines,
   failure frames, video at plan completion.
9. Model MCP that persists: catalog-backed validation, atomic write, `models.changed`
   audit, no hard-coded list.
10. Research-first instruction with sources as artifacts.
11. Takeover policy per `12-takeover-policy.md`, with the negative test.
12. Transport decision, then re-verify the daemon round trip end to end.
13. Delete the SubQ literals from `bench/`, `demo/` and the MCP example string.

## 23. Verification commands

```
bunx tsc --noEmit
bun test
bunx biome check .
```

Narrow checks used for this audit:

```
bun test test/artifact.test.ts test/ui-evidence.test.ts test/design-review.test.ts
```

Result at snapshot: 17 pass, 0 fail.

## 24. Changelog

- 2026-12-07: first version, plan list only.
- 2026-12-07: rewritten as a full feature ledger after checking the code. Added the
  type-system reality, visual capture gaps, state of the model MCP, transport, and the
  build order.
- 2026-12-07: type-system numbers replaced with measurements (298 `as`, 76 `!`, 571
  strict-flag errors) and linked to `15-strict-types.md`.
- 2026-12-07: added the naming section, measured the generic-name baseline, and linked to
  `16-naming.md`.
- 2026-12-07: naming doc gained the empirical evidence, the frontier-lab findings, and five
  evidence-forced exceptions.
- 2026-12-07: added the structure section and the structure-gate handover step; linked to
  `17-structure.md`.
- 2026-12-07: added the truth-sync section and handover step; linked to `18-truth-sync.md`.
- 2026-12-07: truth sync gained the commit graph, required trailers and a stable
  `Change-Id`, with its own plan step.
- 2026-12-07: dispatch diagnostics added after the day budget silently blocked the first
  plan; linked to `19-dispatch.md`.

## 2026-12-07: the dependency gate was vacuous

`dependency-cruiser` 18.9.0 requires TypeScript `<7.0.0 || >=7.1.0`; this repo
pins 7.0.2. It cruised **zero modules** and reported **zero violations**, so
every "structure gate green" claim before this date covered file size only.

The gate now scans imports itself in `scripts/structure.ts` and fails when it
finds no modules. Turning it on exposed 15 pre-existing violations, all
recorded in the new committed `structure-baseline.json`:

- 12 `application` files importing their own `adapters` (approvals, artifacts,
  events, leases). The inward rule was never true for those capabilities.
- `sessions/domain/session.ts` importing `src/domain.ts`, which also creates the
  domain/adapter cycle.
- `service.ts` and `planner.ts` importing each other.

These are the baseline for step 5, `structure-zero`, which must make the file
empty. The old `.conductor/structure-baseline.json` was gitignored, so a fresh
checkout could not run the gate at all; the baseline now lives at the repo root
and is committed.
