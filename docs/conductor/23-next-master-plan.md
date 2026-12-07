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

| # | Decision | Recommendation |
|---|---|---|
| D1 | Import prefix | `~/*` because Conductor is Bun-only; one map, one gate, runtime smoke. `#src/*` is the standard if Node portability matters more. Do not run both. |
| D2 | Schema library | Zod v4 for boundary decoders. ArkType if inference quality matters more than ecosystem; typia only if a build transformer is acceptable (it is not, today). |
| D3 | Browser | Keep Playwright as binary provider + direct Chromium capture. Browser Use/Stagehand/Browserbase only for future exploratory dogfood, never acceptance. |
| D4 | Landing | Only complete plans land. Rebase, full gate on the combined tree, protected `master`, required CI, merge queue, merge/rebase merge (never squash). |
| D5 | Terminal evidence | asciinema `.cast` is the primary record of a real command session; agg + ffmpeg make the MP4. VHS makes the deterministic final demo. The cast is never replaced by the video. |
| D6 | Computer use | Cua sandbox plus the existing Conductor model. No second agent framework. Sandbox only, action log + video required, deterministic final assertion, bounded repair loop. Archived projects (UI-TARS Desktop, Bytebot) are not adopted. |

## Dispatch shape

This is a roadmap, not one monolithic plan. Dispatch it as three Conductor plans so a
blocked step does not stall everything and the budget stays sane:

| Plan | Steps | Outcome |
|---|---|---|
| 1. Landing and imports | A1–A5, B1–B4 (9) | `master` protected, this branch landed, `~/` enforced everywhere |
| 2. No `as` and truth binding | C1–C8, D1–D3 (11) | assertion gate at zero, decoders at every boundary, runs bound to commits |
| 3. Visual, computer use, remaining | E1–E4, F1–F13, G1 (18) | terminal and screen evidence, Cua loop, skills, campaign lock, tamper guard, final proof |

Plan 1 must land before Plan 2 starts. Plan 2 and 3 can overlap only if they touch
different capabilities; the merge queue decides the landing.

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
no force, no delete, administrators included. The script uses `gh api` and is idempotent;
a token without admin fails with the exact missing permission, not a generic error.

Acceptance: `bun run scripts/protect-master.ts --check`.

Depends: A2.

### A4 `land-current`

Land `conductor/bootstrap-structure` with `landPlan` (fast-forward today, no conflicts),
push `master`, keep the plan branch until the truth event exists.

Acceptance: `bun run scripts/land-verify.ts` (full gate passed; plan commits are
ancestors of `origin/master`; local and remote `master` are equal; `plan.landed` exists).

Depends: A1, A2, A3.

### A5 `plan-branch-lifecycle`

A plan creates `conductor/<plan-id>` from the current `master` at activation, records
`base_commit`, and refuses a duplicate branch or a foreign base. On landing, the branch
is kept until `plan.landed`, then deleted only by the landing operation.

Acceptance: `bun test test/plan-branch.test.ts`.

Depends: A1.

## Phase B: imports

### B1 `import-alias`

Adopt `"paths": { "~/*": ["./src/*"] }` in `tsconfig.json`, keep one map, add a runtime
smoke that imports a module through `~/`.

Acceptance: `bun test test/import-alias.test.ts` (Bun resolves `~/`, `tsc` resolves it,
the module executes).

Depends: A4.

### B2 `import-gate`

Add `scripts/imports.ts`: every repo-internal import in `src`, `test`, `bench`, `scripts`,
`bin`, `demo` must start `~/`; `./`, `../` and absolute paths fail; `node:`, `bun:` and
bare packages pass; every `~/x` must resolve. Add the mirroring ESLint restriction and
fixtures that must fail.

Acceptance: `bun test test/import-gate.test.ts && bun run lint:imports`.

Depends: B1.

### B3 `import-migrate-src`

Rewrite `src` imports to `~`, one mechanical pass, no behaviour change, gate zero.

Acceptance: `bun run lint:imports && bun run typecheck:strict`.

Depends: B2.

### B4 `import-migrate-rest`

Rewrite `test`, `bench`, `scripts`, `bin`, `demo`; update any resolver in the structure
and naming gates.

Acceptance: `bun run lint:imports && bun test`.

Depends: B3.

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
with `z.infer`; no `as`.

Acceptance: `bun test test/schema-kit.test.ts`.

Depends: C1.

### C3 `row-decoders-core`

Decoders for plans, steps, runs, sessions and workspaces; replace the row casts in those
adapters. A bad row is a typed error with the table and column, not a cast.

Acceptance: `bun test test/row-decoders-core.test.ts`; assertion ratchet drops by the
removed count.

Depends: C2.

### C4 `row-decoders-rest`

Decoders for budgets, approvals, campaigns, events, artifacts, leases, memories and
models; replace the remaining row casts.

Acceptance: `bun test test/row-decoders-rest.test.ts`; `as` count in `src/**/adapters` is
zero.

Depends: C3.

### C5 `payload-decoders`

Decode MCP arguments, HTTP bodies, config files, webhook payloads and runtime events at
the boundary. Remove `any` from `mcp-http`, `oauth`, `t3-cli` and `webhooks`.

Acceptance: `bun test test/payload-decoders.test.ts`.

Depends: C2.

### C6 `brand-predicates`

Replace the brand constructor's cast with validating predicates (`isPlanId(text): text is
PlanId`, ULID/UUID regex). Invalid ids throw; no `as`.

Acceptance: `bun test test/types.test.ts test/brand.test.ts`.

Depends: C1.

### C7 `as-zero`

Remove the remaining assertions in batches (engine, capabilities, agent, app, runtime,
telemetry, shared). After each batch the ratchet drops. The final step sets the baseline
to zero and turns the gate into a hard failure.

Acceptance: `bun run lint:assertions && bun run lint:strict && bun test`.

Depends: C3, C4, C5, C6.

### C8 `exhaustive-switch`

Enable `switch-exhaustiveness-check`; add `assertNever` to every closed union; a type test
adds a variant and expects a compile failure.

Acceptance: `bun test test/exhaustive-switch.test.ts`.

Depends: C1.

## Phase D: truth and worktrees

### D1 `run-binding`

The runner records `base_commit`, `result_commit`, `result_tree`, `changed_paths_json`,
`evidence_hash`, `evidence_path` and `worktree_path` for every run; a step cannot be
`done` without a binding or an explicit `no_code_change` record.

Acceptance: `bun test test/run-binding.test.ts`.

Depends: A4.

### D2 `truth-strict`

Backfill old `done` rows to `unverified`; reconciler checks every bound step and no longer
skips unbound rows; stale blocks dependents; the status response carries `stale_reason`.

Acceptance: `bun test test/truth-strict.test.ts`.

Depends: D1.

### D3 `worktree-wiring`

Dispatch creates a worktree when the runtime supports a worktree session; the run works
there; verification merges with `mergeRunWorktree` and records the merged commit. If the
runtime cannot isolate, the step is blocked with a named gate, not silently shared.

Acceptance: `bun test test/worktree-wiring.test.ts`.

Depends: D1.

## Phase E: visual

### E1 `browser-doctor`

A real launch check: Playwright binary present, Chromium starts, a page renders, a PNG is
captured and asserted, a short video is encoded. Fall back to system Chrome if the
Playwright download is missing; report the exact command and version on failure. No
agentic browser in this path.

Acceptance: `bun test test/browser-doctor.test.ts` plus a real capture in the test.

Depends: A4.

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

Depends: A4.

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

Depends: A4.

### F4 `subq-cleanup`

Remove the SubQ model defaults from `bench/live-*.ts`, `bench/campaign-day.ts`,
`demo/t3-*.ts` and the MCP example. Use the configured model role instead.

Acceptance: `bun test test/no-subq.test.ts` (scans the tree and fails on the literal).

Depends: A4.

### F5 `acceptance-policy`

Turn on `requireStrongAcceptance`, require at least one negative criterion for any step
that touches an external boundary, and make weak acceptance fail plan lint.

Acceptance: `bun test test/acceptance-policy.test.ts`.

Depends: C2.

### F6 `transport-decision`

Remove the dead `mcpUrl`/browser reauth flow, or restore it with a live round trip. The
decision is recorded in `conductor.json` and docs, not left implicit.

Acceptance: `bun test test/transport.test.ts`.

Depends: A4.

### F7 `naming-hardening`

Add boolean prefixes, unit suffixes, plural collections, symmetric pairs and a ban on
`handle/process/manage/data` without a witness. Each rule has a failing fixture; the
ratchet starts at the current violations and shrinks.

Acceptance: `bun test test/naming-hardening.test.ts && bun run lint:naming`.

Depends: A4.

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

Acceptance: `bun test test/computer-sandbox.test.ts` (starts a sandbox, verifies a known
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

Acceptance: `bun test test/computer-feedback-loop.test.ts` (a deliberately broken page is
detected, repaired once, then passes; an unfixable page blocks after the budget).

Depends: F9, E2.

### F11 `browser-dogfood`

For web-only plans, use the sandboxed browser. Deterministic navigation and screenshots
use Playwright/CDP. Exploratory steps may use Stagehand v4 or Browser Use, but only inside
the sandbox, with an action log and a bounded task, and never as the only pass condition.
Chrome DevTools MCP or the OpenCode browser can be offered to the coding agent, not to the
daemon.

Acceptance: `bun test test/browser-dogfood.test.ts` (a deterministic page passes without a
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

## Phase G: final

### G1 `final-proof-v2`

Full gate, one real plan on the current model, screenshot, completion video, one evidence
bundle, and a landing to `master` with CI green. The push must be visible in the truth
log and in `git ls-remote`, not just claimed.

Acceptance: `bun run scripts/final-proof.ts --check` (runs the gate, asserts the artifacts,
asserts `master` contains the plan commits and remote equality).

Depends: A4, C7, D2, D3, E2, E4, F1–F13.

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

1. D1: keep `~/` (Bun-only) or switch to `#src/*` (Node-standard)?
2. D4: do you want the engine to merge to `master` itself after CI, or open a PR and let
   the merge queue land it? Recommendation: open a PR; the merge queue is the gate.
3. Should `requireStrongAcceptance` reject plans that lack a negative case, or warn first?
4. Should plan branches be deleted automatically after landing, or kept for a week?
5. Computer use: local Cua sandbox now, or defer until Conductor builds a UI? My
   recommendation is to build the sandbox and loop now, because the loop is the part that
   is hard to retrofit, but to enable it only for UI/desktop plans.
6. Terminal recording: asciinema cast plus MP4 for every command, or only for a declared
   subset? Recording everything costs disk and time; the plan defaults to opt-in per
   criterion.
