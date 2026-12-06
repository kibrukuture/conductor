# Frontier features: strict plan

Four additions borrowed from current frontier agent systems. Each keeps the
suite green and has a regression test.

## 1. Verifier child with an independent context

Problem: a model grading its own work in the same context is unreliable
(Anthropic's long-horizon finding). We verify with commands, but a review pass
runs in the same chat.

Design:
- `StepInput.verifyWith?: { rubric: string; maxAttempts?: number }`.
- After the step's own acceptance passes, create a child plan whose single step
  asks for an independent review against the rubric and requires a verdict file
  `.conductor/verdicts/<parentStepId>.json` shaped `{ "pass": boolean, "reasons": string[] }`.
- The verifier step's acceptance is a command reading that file. Prefer a fresh
  runtime session (createSession) when the adapter supports it, else the same
  session.
- The parent completes only when the verdict passes; a failing verdict repairs
  the parent with the reasons; a blocked verifier blocks the parent.

Acceptance: a passing verdict completes the parent, a failing verdict repairs it
with the reasons in the prompt, and the verifier ran in a different session when
the adapter can create one.

## 2. Memory consolidation

Problem: memories accumulate, duplicate and go stale, and recall degrades.

Design:
- Config `memory.consolidateDays` (default 0, off), `memory.maxPerWorkspace`
  (default 500).
- `consolidateMemories(now)`: normalize text (lowercase, collapse whitespace),
  keep the newest memory per normalized text, drop memories for plans that no
  longer exist and are older than consolidateDays, and enforce the per-workspace
  cap by dropping the oldest unlinked memories first. Audit the counts.
- Runs from tick at most once a day.

Acceptance: duplicates collapse to one, an old unlinked memory is dropped when
the window is set, the cap holds, a linked plan memory survives, and 0 disables.

## 3. Delegation kinds and tiers

Problem: every delegate is the same shape, with no notion of an explorer, a
reviewer or a heavy implementer.

Design:
- `StepInput.delegate.kind?: "explore" | "review" | "implement" | "test"` and
  `tier?: "small" | "standard" | "large"`.
- The child plan's steps inherit a model role: `explore` -> plan, `review` ->
  review, `implement` and `test` -> execute. `tier` selects within the role
  catalog: small takes the last candidate, large the first, standard the first
  healthy.
- The delegate kind and tier are recorded in the child plan title suffix and an
  audit entry.

Acceptance: each kind maps to the expected role, tiers pick the right catalog
entry, and a child without a kind behaves as before.

## 4. Agent-visible observability

Problem: the agent cannot see the engine's own state while it works.

Design:
- New read-only MCP tools: `conductor_runs_list` (recent runs with step, status,
  duration), `conductor_events_recent` (recent normalized events), and
  `conductor_metrics_get` (the metrics snapshot when one is configured).
- `conductor_status` already exists and stays.
- Every tool is read-only and paginated by a limit.

Acceptance: each tool returns rows created by a real tick, a limit caps them,
and none of them mutates the database (compare a state hash before and after).
