# Nx: removed

Nx was tried on 2026-12-09 and removed the same day. It is not used in this repository.

## Why it was removed

Real `nx affected` on 30 commits selected all 21 projects on 19 commits and none on 11. It never selected a partial set. Every source change reaches `root-engine` or `root-shared`, and Nx walks dependents through those hubs, so affected collapses to the full workspace. A selector that always selects everything is slower than the plain suite, not faster.

| Measurement | Value |
|---|---|
| Commits analyzed | 30 |
| All 21 projects affected | 19 |
| No project affected | 11 |
| Partial set | 0 |

## What was removed

`nx.json`, the 21 `project.json` files, the `nx` dev dependency and its lock entries, the `.nx/` ignore, the four remaining Nx plans, and the plan manifests. The measurement is recorded here so the decision is not repeated.

The suite stays `bun test`, sharded in CI, and the gate stays `bun run gate`.
