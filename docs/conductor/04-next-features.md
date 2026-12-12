# Next features: strict plan

Six additions to Conductor itself, in dependency order. Each one lands with a
regression test and keeps `bunx tsc --noEmit && bun test` green.

## 1. Full-text search and retention

Problem: finding what happened means scanning JSON, and the event and audit
tables grow forever.

Design:

- Migration: `search_index(kind TEXT, entity_id TEXT, text TEXT)` plus
  `CREATE VIRTUAL TABLE search_fts USING fts5(text, content='search_index', content_rowid='rowid')`
  and triggers to keep them in sync, or explicit writes from one helper.
- Index events (type plus a short payload), steps (title and description) and plans
  (title and goal) at insert time.
- `Conductor.search(query, { kind?, limit? })` and MCP `conductor_search`, CLI
  `conductor search <query>`.
- Retention: config `retention: { eventsDays: 0, auditDays: 0 }` (0 keeps
  everything). A tick prunes processed events and old audit rows past the
  window and audits the count.

Acceptance: an event is found by a word in its payload; a pending event is never
pruned; retention 0 keeps everything.

## 2. Cross-plan memory

Problem: each plan starts from zero even though earlier plans learned things.

Design:

- Migration: `memories(id, workspace_id, plan_id, kind, text, tags_json, created_at, updated_at)` plus FTS.
- `Conductor.remember({ workspaceId, planId?, kind, text, tags? })` and
  `recall(query, { workspaceId, limit })`.
- When a plan finishes (done or blocked), record one memory with the goal and the
  step outcomes.
- Prompt composition includes the top recalled memories for the step text, within
  a small budget (`memory.maxTokens`).
- MCP `conductor_memory_add`, `conductor_memory_search`.

Acceptance: a completed plan writes a memory; a later relevant plan's prompt
contains it; an unrelated memory is not included.

## 3. Eval harness

Problem: classifier and planner quality is asserted by scattered tests, not
measured.

Design:

- `src/eval.ts`: `runClassifierEval(cases)` and `runProposalEval(cases)`.
- Case file shape: `{ name, request, expect: { decision?, minScore?, maxScore?, stepKeys? } }`.
- CLI `conductor eval --file <cases.json>` printing per-case pass/fail and a score.
- A fixture with the real prompts from this project.

Acceptance: the fixture passes; a deliberately wrong expectation fails and names
the case.

## 4. Sub-plan delegation

Problem: a big step has no way to expand into its own plan.

Design:

- Migration: `plans.parent_plan_id`, `plans.parent_step_id`.
- `StepInput.delegate?: { title, goal, steps }` (or a proposal callback).
- On dispatch of a delegate step: create the child plan, dispatch its first step,
  and mark the parent step running. When the child plan is done, the parent step
  moves to verifying (acceptance still applies).
- The plan document lists children.

Acceptance: a delegate step creates a child plan, the child runs, and the parent
step completes only after the child is done.

## 5. Fan-out across sessions

Problem: concurrency works but is not proven or capped per workspace.

Design:

- Keep one run per session, and rely on `dispatchReadySteps` iterating all
  sessions.
- Enforce `budgets.workspace.maxConcurrent` across a workspace (already counted
  per plan; make it per workspace).
- Add a test with three sessions and three plans that dispatches three runs in
  one tick, and one that respects a cap of two.

Acceptance: three sessions run three steps concurrently under one Conductor, and
the cap is respected.

## 6. Idempotency at every external boundary

Problem: some external calls rely on the caller not retrying.

Design:

- Audit table in docs: runtime prompt (run id), thread launch (client request id),
  webhook ingest (dedupe key), notifications (outbox dedupe), write-back (outbox
  dedupe), integration cursors.
- `Integration.report` gets an `idempotencyKey`, included in the comment text as a
  hidden marker (`<!-- conductor:run:<id> -->`) so a duplicate is detectable.
- A test replays the same outbox item twice and asserts one external call.

Acceptance: every boundary is listed with its key, and a duplicate outbox
delivery makes one external call.
