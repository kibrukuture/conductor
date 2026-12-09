# Nx affected tests for Conductor

Decision record and measurement baseline. The decision is to use Nx 24.1.1 as the project graph and task cache. No custom selector, graph, preload or cache is written. The test target stays `bun test`.

## Why Nx

- Nx models each capability as a project and selects tasks from their declared inputs, not from a hand-written list.
- `nx affected -t test --base=<sha> --head=<sha>` selects only the projects whose inputs changed, and the tasks of the projects that consume their outputs.
- Nx hashes inputs, so a fixture, config, schema, lockfile or tsconfig change is visible instead of an invisible filesystem read.
- Nx caches successful results, so an unchanged project is a cache hit.
- `dependsOn` orders tasks but does not carry a change; the change crosses a boundary only through declared inputs such as `^production` or dependent outputs. This is the documented Nx rule and it is the main configuration risk.

Primary sources read on 2026-12-09:

- https://nx.dev/ci/features/affected — "nx affected selects and runs only the tasks that need to run for the given changes"; it uses Git, selects tasks whose inputs include a changed file, and selects tasks that read the outputs of a selected task.
- https://nx.dev/reference/project-configuration — project targets live in `project.json` or `package.json`, `nx:run-commands` runs a command, `cache: true` caches a target, and `inputs` / `namedInputs` / `dependsOn` are explicit.

## Current measurements

Measured on this workspace on 2026-12-09.

| Measurement | Value |
|---|---|
| Full serial suite | 97.04s wall, 1,480 tests / 228 files (junit run, 2026-12-09) |
| Local default pass, four workers | 12.9s (208 files, 120s ceiling) |
| Local heavy pass, four workers | 18.4s (20 files, 240s ceiling) |
| CI shard 1 / 2 / 3 / 4 | 1m4s / 1m10s / 42s / 1m5s |
| CI aggregate gate job | 29s |
| Slowest test files | conflict-resolver 5.24s, visual-assert 4.41s, recording-policy 4.23s, land-policy 3.77s, visual-capture 3.09s, visual-failure 2.97s, terminal-wiring 2.88s, truth-reconciler 2.40s, branch-cleanup 2.39s, visual-video 2.02s |
| Nx version to install | 24.1.1 |

The current CI runs the full suite in four native `--shard` jobs, about 57 files each, and the required `gate` job aggregates them. This is the baseline Nx must match or beat.

## Project model

One Nx project per capability under `src/capabilities`, plus one each for `src/engine`, `src/app`, `src/runtime`, `src/shared`, `src/agent`, and the test helpers and fixtures.

There are 15 capability projects and 6 root projects, 21 in total:

```
src/capabilities/approvals        src/capabilities/artifacts
src/capabilities/browser          src/capabilities/campaigns
src/capabilities/compaction       src/capabilities/computer
src/capabilities/events           src/capabilities/leases
src/capabilities/models           src/capabilities/plans
src/capabilities/runs             src/capabilities/sessions
src/capabilities/steward          src/capabilities/truth
src/capabilities/visual
src/engine  src/app  src/runtime  src/shared  src/agent  test
```

Each capability project owns the test files that exercise it. `test/` owns only the shared helpers and fixtures and is an input to every test target. The capability test command lists the files that belong to the project; it does not run `bun test` over the whole tree.

The import graph has 121 edges. It is dense in the roots: `src/engine` imports 15 projects, `test` imports 20, `src/app` imports 11, `src/capabilities/plans` imports 10, `src/capabilities/runs` imports 8. A change to `src/shared`, `src/engine` or `test` selects every project. That is the conservative, correct behavior and it is why affected alone is not the merge gate.

## Real nx affected over the last 30 commits

Measured with `nx show projects --affected` on the same 30 commits the simulation used (ending at `1af565b`), against the real graph: 21 projects, 121 edges. These are the real nx affected results, not a simulation.

| Result | Count |
|---|---|
| Commits analyzed | 30 |
| Commits where every project is affected | 19 |
| Commits where no project is affected | 11 |
| Commits with a partial set | 0 |
| Average affected projects | 13.3 of 21 |
| Minimum / maximum | 0 / 21 |

The distribution is bimodal: 0 or 21, nothing in between. The 11 zero rows are docs, CI and branch-sync commits that touch no project input. Every commit that changed source selected all 21 projects.

| Commit | Affected | Subject |
|---|---|---|
| `1af565b` | 21 | Merge pull request #32 from kibrukuture/conductor/steward-proof-handoff-fix |
| `8bfad58` | 21 | refactor: make the gate the only required merge check |
| `35a78ae` | 0 | fix: allow the merge referee model call five minutes |
| `fb05de4` | 21 | fix: print the conductor error message at the CLI boundary |
| `dec61bd` | 0 | fix: give CI shards the measured visual-test timeout |
| `01a0370` | 0 | fix: send the OpenCode session header from the merge referee |
| `2e653d4` | 0 | fix: count only the successor handoff in the Steward proof |
| `22b1430` | 0 | Merge pull request #31 from kibrukuture/conductor/01M9D57MH30R6R7RQ081XP2C62 |
| `1789fea` | 0 | proof: write the first marker |
| `aade517` | 0 | fix: run the Steward proof in the workspace session |
| `7dcfe95` | 21 | Merge pull request #30 from kibrukuture/conductor/01M9CNY7KM9WF05J90D6GAY0NP |
| `5adb00c` | 0 | docs: name the CI gate as the proof |
| `b1577ba` | 21 | feat: run the real merge referee in CI |
| `6f2d3fa` | 21 | perf: shard the full suite across CI jobs |
| `bb7a1e2` | 21 | chore: close the audit plan with a clean gate |
| `71d181a` | 21 | docs: record the verified Steward audit |
| `bcad5fb` | 21 | fix: bound the legacy base-null plan and the silent blocker revision |
| `f6b1038` | 21 | fix: close the Steward capacity and status gaps |
| `9d363fb` | 21 | fix: one scheduler for campaigns and the Steward |
| `14281ce` | 21 | fix: keep a Steward failure inside its tick phase |
| `d4140ea` | 21 | fix: keep a revised plan's done steps in the landed proof |
| `b0c9252` | 21 | fix: resolve the multiple-active anomaly instead of recording it |
| `1da9a50` | 21 | fix: preflight the Steward fence and handoff key before submit |
| `278e61c` | 21 | fix: own the Steward slot and seed the bootstrap handoff |
| `14bec65` | 0 | chore: sync the Steward audit branch with merged master |
| `519f0ae` | 21 | Merge pull request #29 from kibrukuture/conductor/01M9CE4N8KD0CHJ2R7A1X33CGT |
| `83afc4a` | 0 | docs: record the post-landing Steward proof |
| `616044e` | 21 | feat: add the Steward live proof harness |
| `873843b` | 0 | chore: sync the Steward live-proof branch with merged master |
| `a9f587c` | 21 | Merge pull request #28 from kibrukuture/conductor/01M9CE457TW43ESDGP9FSKM8MB |

Why there are no partial rows: a capability change reaches `root-engine` or `root-shared`, and those hubs feed nearly every project. Nx walks dependents transitively, so the fan-out selects the whole workspace before any capability stays local. The simulation counted direct import edges and assumed test files would map to one capability; both assumptions were wrong.

The honest conclusion: affected is not a win for this repository. It saves only commits that change no source, which are cheap anyway. The cache is the only remaining candidate, and it cannot help a cold merge queue or a PR that selects all 21 on its first run.

## Inputs

Every test target declares:

- the project source;
- the project's test files;
- `test/` helpers and fixtures;
- `conductor.json`;
- `package.json` and `bun.lock`;
- `tsconfig.json` and `tsconfig.strict.json`;
- any gate baseline the project reads (`naming-baseline.json`, `naming-vocabulary.json`, `structure-baseline.json`, `eslint-suppressions.json`, `tsconfig.strict-baseline.json`).

A lockfile change is an input change. Nx's default is that a lockfile change affects every task; the model keeps that conservative default. Do not set `projectsAffectedByDependencyUpdates: "auto"` unless the real affected measurement proves it is safe.

A fixture change is an input change, not an invisible read. A fixture under `test/` selects every test target because `test` is a shared input. A fixture under a capability selects that capability and its dependents.

## Boundaries

- Step acceptance: `nx affected -t test --base=<step base>`.
- Plan final check: `nx run-many -t test`, with cache hits.
- PR CI: `nx run-many -t test`, with the Nx cache restored and saved.
- Merge queue: `nx run-many -t test --skip-nx-cache`, cold, on the combined tree.
- Nightly: `nx run-many -t test --skip-nx-cache` on master, to catch cache and graph drift.
- Never merge on the affected set alone.

The merge queue is deliberately cold. Affected and cache make the PR fast; the cold merge run is the proof that the cache did not hide a test.

## Cache

- Local cache: `.nx/cache`, ignored by git.
- CI cache: restore and save `.nx/cache`, keyed by the lockfile and the Nx version.
- Cache only successful tasks. A failed or timed-out task is never stored as a pass.
- Report cache hits and misses per run, so a suspiciously fast run is visible.
- `--skip-nx-cache` is mandatory for the merge queue and nightly.

## Risks

- **Dense roots.** `src/shared`, `src/engine` and `test` select every project. The win is capability-only changes, not root changes.
- **Test mapping.** The model must map each test file to its capability. A wrong mapping is a missed test; the validation plan includes capability, fixture, shared and no-change cases.
- **`dependsOn` is not an input.** The graph must declare `^production` or the dependent outputs, or a change will not reach the consuming project. The validation plan includes a shared-change case that must select dependents.
- **Lockfile default.** A lockfile change selects everything. That is correct, but it means dependency updates are full runs.
- **Cache drift.** A stale cache is a missed test. The merge queue and nightly cold runs are the backstop.
- **Gate approvals.** `package.json` and `conductor.json` are in `PROTECTED_GATE_FILES`; `nx.json` and the project files are not. The user rule requires the same approval for them. The `nx-baseline` plan's first step requests the approval for `package.json` and `conductor.json`, and the commit carries `Conductor-Gate-Work` naming `nx.json` and the project files. Closing the gap in `PROTECTED_GATE_FILES` is itself a gate change and belongs in that step.
- **Nx version.** 24.1.1 is the version measured by `npm view nx version` and the global `nx --version` on 2026-12-09. Pin it.

## Verdict

The measurement kills the affected case. Keep the current four shards and stop the Nx program after this plan.

The hard evidence:

- 19 of 30 commits select all 21 projects. 11 select none. No commit selects a partial set.
- Every source-changing commit selects all 21, because `root-engine` and `root-shared` are hubs and Nx walks dependents transitively.
- The current split is 13s default plus 18s heavy; CI shards finish in 42s to 1m10s. The Nx cold run is 49.9s, dominated by `root-shared` at 49.8s.
- A cache cannot help the merge queue, which is deliberately cold, and cannot help a PR that selects all 21 on its first run. It helps only repeated local runs of unchanged projects.

Decision:

1. Keep the four native `--shard` jobs and the aggregate gate. Do not wire Nx into CI.
2. Do not build `cache`, `wiring`, `validation` or `full-proof`. Their premise, a partial affected set, does not exist here.
3. Keep `nx.json` and the 21 project files only if they are useful for local exploration; they add no gate coverage. Removing them is a separate, deliberate change.
4. If the graph is ever split (a thin engine core, capability-local tests, no shared test helper), re-run this measurement before reopening the program.

## Plan order

1. `nx-baseline` — install Nx, one project per capability, test targets, verify `nx run-many` equals the current suite.
2. `inputs-and-graph` — inputs, dependsOn, real affected counts on 30 commits.
3. `cache` — local and CI cache, hit reporting, cold merge.
4. `wiring` — step affected, plan run-many, merge cold, tests.
5. `validation` — capability, fixture, shared and no-change cases; cold equals full.
6. `full-proof` — measure the reduction, prove no missed tests, prove the merge is cold.

Every plan final check is `bun run gate`. Plans 1 and 2 ran. Plans 3 to 6 are stopped: the real affected measurement removed their premise.

## Unverified

- The real cache hit rate. The cold run is measured at 49.9s.
- The exact mapping of each test file to its capability beyond the partition check.
- The Nx install cost and the lockfile change, which are now recorded in `package.json` and `bun.lock`.

## Created plans

| Plan | Id | Status |
|---|---|---|
| nx-baseline | `01M9D7X0AT2QE9TWMA6PYGQP9E` | done, merged #33 |
| inputs-and-graph | `01M9D7X0C2YVXSK3NG9TBRTNEY` | active, this plan |
| cache | `01M9D7X0D816QGNG01HJJ5SVHS` | stopped: affected selects all 21 |
| wiring | `01M9D7X0EGTBT63JY9MW6NSN86` | stopped: affected selects all 21 |
| validation | `01M9D7X0FRPA5CRZG974HYEN52` | stopped: affected selects all 21 |
| full-proof | `01M9D7X0GYDV4BP2WMZXB8GJQF` | stopped: affected selects all 21 |
