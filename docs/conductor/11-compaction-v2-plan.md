# Compaction v2: strict plan

Follows docs/conductor/09-compaction-research.md and 10-compaction-plan.md.
Each step keeps the suite green and cites its evidence.

## 1. AGENTS.md and skills review

Evidence: Codex and other harnesses read AGENTS.md; Claude reads CLAUDE.md.
The convention is a short, imperative file with commands, layout and pointers,
not an essay. Skills hold detail that is loaded on demand (Anthropic skills
guidance: concise, progressive disclosure, one level of references).

Design:

- Write AGENTS.md, under 50 lines: what Conductor is in two sentences, the
  commands (bun test, bunx tsc --noEmit, bunx biome check ., the benches), the
  layout, and pointers to docs/conductor/03-house-rules.md and skills/.
- Add two skills: `campaign-operations` (start, inspect, stop, target a thread,
  supervise with launchd) and `compaction` (when to compact, the canary, facts
  are data, thresholds).
- Keep CLAUDE.md untouched.

Acceptance: AGENTS.md exists and is under 50 lines, loadSkills finds six skills,
and bun test is green.

## 2. Post-compaction context re-injection

Evidence: Claude Code reloads CLAUDE.md and memory from disk around the summary.

Superseded: Conductor no longer reads AGENTS.md or writes a plan file into the
project. The plan is carried in every prompt. The original design was:

Design: after a compaction, the next prompt includes a bounded "Project rules"
block read from AGENTS.md (capped by `compaction.contextReinjectTokens`, default
300), plus the plan-document pointer that already exists. Never inline more than
the cap; never read outside the workspace root.

Acceptance: a dispatched prompt after compaction contains the AGENTS.md heading,
a huge AGENTS.md is truncated to the cap, and no file outside the root is read.

## 3. Structured checkpoint

Evidence: OpenCode writes Objective, Requirements, Decisions, Work State, Next
Move, Relevant Files, Important Context; Cursor writes task, technical details,
files, errors, remaining tasks.

Design: `buildCheckpoint(db, planId)` returns those seven sections from the
database: the objective from the plan goal, requirements from step acceptance,
decisions from stored memories of kind decision, work state from step statuses,
next move from the open step, relevant files from artifacts, important context
from the latest failure and the plan status. It enters the prompt as a
"Checkpoint" block, bounded by `compaction.checkpointTokens` (default 500).

Acceptance: each section is present for a plan with data, an empty plan gets
explicit "none" values not blanks, and the block respects the token cap.

## 4. Compaction strategy and cache awareness

Evidence: OpenCode sends the whole conversation including the tail so the
summary call reuses the prompt cache; Codex can use remote compaction.

Design: config `compaction.strategy: "runtime" | "local"` (default runtime).
Runtime invokes the adapter's compact after the projection (today's behavior);
local only projects. Add an adapter capability `nativeCompaction?: boolean` and,
when true, rely on it and log `session.native_compaction` instead of the generic
command. Document the cache reasoning in docs/conductor/09-compaction-research.md.

Acceptance: strategy local never calls compact, runtime does, a native adapter
is preferred, and the audit records which path ran.

## 5. Paired continuation eval (Compact-Bench style)

Evidence: Compact-Bench pairs full-history and summary-only continuations from
the same repository state and judges with the task's own tests.

Design: `bench/compaction-paired.ts` uses a file database. For each scenario:
run a multi-step plan to a midpoint, snapshot the database file, continue to
completion and record the outcome and step statuses (baseline). Restore the
snapshot, replace the session's event tape with the projection (insert the
projected items as events, delete the originals), continue, and compare. Report
per scenario: preserved, damaged, rescued, unsolved, plus recurring-detail
retention. Exit non-zero when a scenario is damaged.

Acceptance: at least 6 scenarios run, the report prints the four labels, and a
deliberately aggressive policy (keepRecent 0, maxFacts 0) produces at least one
damaged scenario, proving the eval can detect loss.
