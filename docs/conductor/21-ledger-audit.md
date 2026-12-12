# Ledger audit: what `14-outstanding-work.md` actually has

Audited 2026-12-07 against the tree at `7025fa5` on `conductor/bootstrap-structure`.
The ledger was written earlier the same day; several of its rows are now stale because
the 29-step master plan landed after it. This file corrects those rows and lists what
remains. It does not change code.

## The short answer

No, not everything in `14-outstanding-work.md` is done.

The 29-step master plan covered the six large designs it selected: structure, naming,
strict types, visual evidence, truth sync, dispatch diagnostics, research-first, takeover
and the final proof. The ledger is broader than that plan. Its remaining gaps are:

1. Five agent skills are still missing (`design-review`, `dogfood`,
   `naming-and-structure`, `observability-for-agents`, `type-safety`).
2. Dogfooding is a rule in a doc, not a prompt line or an artifact.
3. `as` is still used 286 times in `src`; the rule says never.
4. Truth sync is storage plus primitives, but the runner does not bind a run to a
   commit, so the reconciler skips unbound rows and plan landing does not exist.
5. Visual proof is built and used manually, but baselines, failure frames and
   completion video are not wired into verification.
6. Two campaigns can still drive one thread.
7. SubQ literals remain in `bench/`, `demo/` and one MCP example.
8. `requireStrongAcceptance` is off; negative cases are still practice.
9. The T3 transport decision (`mcpUrl` versus CLI) is still open.
10. The blind tree reader designed in `17-structure.md` is not built.
11. Terminal sessions are not recorded; there is no asciinema `.cast` in the evidence
    bundle and no terminal video at plan completion.
12. There is no computer-use or agentic browser dogfood loop. Conductor cannot launch a
    desktop or browser sandbox, watch what it built, and feed the failure back into a
    repair step.

## Corrected ledger

| §   | Claim in 14                                                     | Actual now                                                                                                                                                                                                                                                                                | Evidence                                                                                            |
| --- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1   | Plan engine tables, dispatch, retries, escalation               | REAL. Rematerialization is on in `conductor.json`.                                                                                                                                                                                                                                        | `test/plans*`, `test/campaign*`, `policy.rematerializeSession: true`                                |
| 2   | Acceptance kinds, artifact checks, weak-artifact lint, verifier | REAL. `requireStrongAcceptance` still off. Negative cases not enforced.                                                                                                                                                                                                                   | `src/agent/verify.ts`, `src/agent/acceptance.ts`, `conductor.json`                                  |
| 3   | Visual capture NOT BUILT; video NOT BUILT                       | **STALE.** Capture, non-blank/region assertions, baseline diff, failure frames and MP4 video exist and pass 22 tests. The final proof used them. Baselines/failure frames/video are not wired into `verifyStep`; the proof was captured by a script.                                      | `src/capabilities/visual/`, `test/visual*`, `.conductor/proof/final-proof.png`, `.mp4`              |
| 4   | Design review real but OFF; skill missing                       | Checklist and policy are REAL and ON. `skills/design-review/` is still missing.                                                                                                                                                                                                           | `src/compaction.ts`, `conductor.json` `requireDesignReview: true`                                   |
| 5   | 7 skills; 5 missing                                             | 8 skills load. `research-first` was added. Missing: `design-review`, `dogfood`, `naming-and-structure`, `observability-for-agents`, `type-safety`.                                                                                                                                        | `ls skills`, `test/skills.test.ts`                                                                  |
| 6   | 7 `any`, 308 `as`, 76 `!`, no brands, 571 strict errors         | **STALE.** 15 `any` reports remain. 286 `as` in `src` (15 are `as const`, ESLint count). 0 non-null assertions in `src`. Brands exist in `src/shared/ids.ts`. Strict TS baseline is empty; `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature` are staged, not enabled. | `grep`, `tsconfig.strict-baseline.json`, `src/shared/ids.ts`, `test/types.test.ts`                  |
| 6b  | Naming gate/ledger/blind reader NOT BUILT                       | **STALE.** Gate, vocabulary, cohesion, ledger and ratchet exist. Baseline has 3 co-change keys (`cli/run.ts`, `engine/service.ts`, `shared/config.ts`); no other naming violations.                                                                                                       | `scripts/naming*.ts`, `naming-baseline.json`, `bun run lint:naming`                                 |
| 6c  | Structure flat; gate not built                                  | **STALE.** Capabilities, capabilities-first tree, structure gate and empty violation baseline exist. `service.ts` is 581 lines (was 3,782). 16 soft-size proofs. No blind tree reader.                                                                                                    | `src/capabilities/`, `structure-baseline.json`, `structure-cohesion.json`, `bun run lint:structure` |
| 6d  | Truth sync NOT BUILT                                            | **PARTIAL.** Columns, evidence bundles, hash-chained log, reconciler, commit graph and commit/push policy exist. Runner does not write commit bindings; reconciler counts unbound rows and leaves them; no plan landing. Push policy is not called by verification.                       | `src/capabilities/truth/`, `test/truth-*`, `test/evidence-bundle.test.ts`                           |
| 6e  | Dispatch diagnostics NOT BUILT                                  | **STALE.** Every gate, `conductor why`, status budget/thread/lease/health, `budget set` with token, activation preflight, stale-thread audit and T3 contract check exist. Contract check runs in selfcheck only; preflight is local-only.                                                 | `src/capabilities/runs/application/dispatch-diagnostics.ts`, `test/dispatch-diagnostics.test.ts`    |
| 7   | Self-check 11 checks; observability skill missing               | 12 checks plus the T3 contract check. Skill still missing.                                                                                                                                                                                                                                | `src/telemetry/selfcheck.ts`                                                                        |
| 8   | Dogfooding NOT BUILT                                            | Still not built: no prompt line, no exercised-surface artifact.                                                                                                                                                                                                                           | `grep dogfood skills src` returns only docs                                                         |
| 9   | Model MCP mostly NOT BUILT                                      | **STALE.** `models_catalog`, `models_validate`, `models_set` with atomic write, `models.changed` audit, variant validation and SubQ guard exist with tests.                                                                                                                               | `src/capabilities/models/application/model-admin.ts`, `test/models-mcp.test.ts`                     |
| 10  | Transport open; dead thread mapping missing                     | Dead-thread mapping and `createSession` exist in the T3 CLI adapter. `mcpUrl` is absent; CLI is the de facto path. Decision still open.                                                                                                                                                   | `src/runtime/t3-cli.ts`, `conductor.json`                                                           |
| 11  | Recover on tick / stall activity NOT VERIFIED                   | Tick runs recovery, stale-run reconcile, stall reaping and orphan repair.                                                                                                                                                                                                                 | `src/capabilities/runs/application/tick.ts`, `recovery.ts`                                          |
| 12  | Tape scoped per session NOT BUILT; fillUnknown uncommitted      | **STALE.** Events have `session_id` (migration 18) and `readTape(sessionId)` filters by it. `fillUnknown` is committed.                                                                                                                                                                   | `src/shared/db.ts`, `src/capabilities/events/application/read-tape.ts`                              |
| 14  | Classifier reasons UNVERIFIED                                   | REAL; tests assert reasons sum to the score and rules fire.                                                                                                                                                                                                                               | `test/classifier.test.ts`                                                                           |
| 16  | SubQ literals remain                                            | Still true: `bench/live-*.ts`, `bench/campaign-day.ts`, `demo/t3-*.ts` default to `subq/subq-savant-latest`.                                                                                                                                                                              | `grep -ri subq bench demo`                                                                          |
| 17  | Two campaigns one thread is PRACTICE                            | Still true; `campaigns.session_id` has no unique active constraint.                                                                                                                                                                                                                       | schema, campaign tests                                                                              |
| 19  | Takeover fully unbuilt                                          | **STALE.** Controller, ladder, score, hysteresis and negative test exist. It is not called by the daemon.                                                                                                                                                                                 | `src/engine/takeover.ts`, `test/takeover.test.ts`                                                   |
| 20  | Deferred visual tooling                                         | Partly obsolete: Playwright/Chromium, ffmpeg, pixelmatch and failure frames exist. Baselines and engine hooks remain.                                                                                                                                                                     | `package.json`, `src/capabilities/visual/`                                                          |
| 21  | Open decisions                                                  | Mostly open: transport, strong acceptance, selfcheck repair policy. Policies are now ON (visual, design, research).                                                                                                                                                                       | `conductor.json`                                                                                    |

## Remaining work, grouped

**Landing and git**

- Nothing merges a completed plan into `master`. The branch is 48 commits ahead of
  `origin/master`; `master` is an ancestor, so this one is a fast-forward with no
  conflicts, but no gate requires it and `master` has no protection.
- No CI workflow exists; no required checks, no merge queue, no branch protection.
- No plan-branch lifecycle: plans do not create their branch from the current trunk,
  and no merge step records the landing commit in the truth log.

**Types**

- 286 `as` in `src`, 15 `as const`, 15 `any` reports. The rule says never.
- SQLite rows, MCP arguments, config files and runtime payloads still cast at the
  boundary instead of decoding.
- `as const` is allowed by the standard ESLint rule, so a custom rule is required for
  "never".
- `exactOptionalPropertyTypes` and `noPropertyAccessFromIndexSignature` are still
  staged.

**Truth**

- Runner does not record `base_commit`, `result_commit`, `result_tree`,
  `changed_paths`, `evidence_hash` or `worktree_path`; done steps are not bound.
- Reconciler deliberately skips unbound rows, so it cannot yet enforce done.
- Worktree isolation is a primitive; dispatch does not use it.
- Commit/push policy is a primitive; verification does not call it.

**Visual**

- Baselines, failure frames and completion video are not part of `verifyStep` or plan
  completion; only the manual proof used them.
- Browser capture works; the Playwright failure was the library's process handshake
  under parallel test files, bypassed by driving Chromium directly. See
  `22-browser-and-types-research.md`.
- No terminal recording: command evidence is stdout/stderr hashes, not a replayable
  `.cast` and not a video.
- No computer-use loop: no sandbox, no action log, no screen/video feedback into repair.

**Remaining ledger items**

- Five skills, dogfood enforcement, campaign thread lock, SubQ cleanup, strong
  acceptance and negative cases, transport decision, blind tree reader, naming
  hardening.

## What this audit does not claim

- It does not claim the engine is production-ready. It claims the listed code and
  gates run as described at `7025fa5`.
- It does not treat a passing unit test as proof that a live path is wired; the
  "remaining" list is exactly where that distinction matters.
