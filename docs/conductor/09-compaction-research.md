# Compaction research and design

What the evidence says about compressing an agent's context, and what Conductor
should do about it.

## What T3 Code does today

T3 does not implement compaction. It sends `/compact` as a provider command
(`CommandPolicy`) and each runtime does its own thing: Claude has an auto-compact
threshold, manual `/compact` and cache-aware idle compaction above 200k tokens;
OpenCode 2 has `compaction` config (`auto`, `buffer`, `keep.tokens`). T3 provides
the interface and the provider provides the quality. T3 has no idea what the
task needs to survive.

## The evidence

**Context rot (Chroma, 2025).** Across 18 models, performance degrades
non-uniformly as input length grows, even on trivial tasks. Distractors make it
worse, and the effect grows with length. On LongMemEval, the same questions
scored far higher with a focused ~300-token context than with the full ~113k
token history. More context is not more capability.

**Memory tiers (MemGPT, arXiv 2310.08560).** Treat the context like an OS page
cache: a small main context, a large external store, and the agent moving data
between them with function calls. The insight is that the window is a cache, not
the memory.

**Context editing and the memory tool (Anthropic, Sep 2025).** Clearing stale
tool results plus an external memory directory improved agentic-search
performance by 39% over baseline (29% for context editing alone), and cut token
consumption 84% in a 100-turn evaluation. The cheapest, highest-yield operation
is dropping old tool output, not summarizing prose.

**Agent context compression survey (EMNLP 2026).** A pipeline of Select,
Compress, Store, Recover, with three failure classes: F1 a bad pre-compression
decision, F2 information loss during compression, F3 failure to access what was
stored. It argues evaluation should measure the compressed state (density,
recoverability, propagation risk, overhead), not only task success.

**Compact-Bench (arXiv 2610.31710, 2026).** The most sobering result: LLM
summaries retain at most 16.0% of recurring details, production summaries 15.7%
at the first boundary, while mechanical extraction retains 79.1%. Stable damage
across 14 summarizer backbones ranges from 5% to 64% of otherwise successful
repairs. One repair was damaged by 13 of 14 backbones. Summarization is the
lossy part; extraction is the faithful part.

## The design: Recoverable, Mechanical, Verified compaction

Grounded in the evidence above, in priority order:

1. **Never destroy.** The complete tape stays in the database or R2. Compaction
   only changes the projection sent to the model. This removes F3 by
   construction: anything dropped can be recovered with search.
2. **Select mechanically.** Extract the structured facts from the database and
   tool events: acceptance commands, file paths, ids, error strings, decisions,
   step statuses. Do not ask a model to remember them; Compact-Bench shows that
   is where they disappear.
3. **Clear tool results first.** Replace raw outputs with a one-line outcome and
   an artifact pointer. Highest yield per token, lowest risk (Anthropic's 29%
   and 84% numbers).
4. **Externalize and retrieve.** The plan document, memories and FTS over the
   tape are the long-term memory. The agent pulls a detail back on demand
   instead of carrying it.
5. **Summarize last, prose only.** If a narrative summary is still needed, give
   it a small budget, and never summarize a summary: after two passes, promote
   facts into memory instead.
6. **Control policy at safe boundaries.** Trigger from the measured
   `contextUsage` ratio at a step boundary, never mid tool call. The agent may
   also ask for a checkpoint.
7. **Verify the result.** After compaction, a canary asks the agent to restate
   the goal, the current step, the acceptance command and the next action, and
   Conductor compares those to the database. If the canary fails, re-inject the
   handoff.
8. **Hand over when unrecoverable.** A thread that keeps resetting or is
   enormous gets replaced by a fresh thread with the handoff, and the session
   row is re-pointed. This happened for real: a 3,730-item thread in `failed`
   state was continued in a new one with no work lost.
9. **Evaluate like Compact-Bench.** Take a completed plan, compact it at a
   boundary, and check whether a fresh agent can finish from the compacted
   state, paired against the full-history continuation. Report task
   preservation, recurring-detail retention and token reduction.

## The finding worth calling a breakthrough

The field's default is to summarize. The measurements say summarization keeps
about one sixth of the details that matter, while mechanical extraction keeps
about four fifths, and retrieval makes the rest recoverable. So the highest
fidelity compaction is: project mechanically, prune tool output, keep the
original searchable, and use the model only for the last prose. Conductor is
unusually well placed to do this because it already owns the authoritative
state (plan, steps, runs, events, memory, search) that a summarizer would be
guessing at.

## What to implement in Conductor

- `buildHandoff(planId)` from the database (extend the existing prompt context).
- `compactProjection(sessionId)`: prune tool results, keep pointers, cap prose.
- `canaryCompaction(sessionId)`: ask and check the four facts.
- `handoverSession(sessionId)`: create a thread, re-point, seed the handoff.
- `bench/compaction.ts`: the paired evaluation above.
- Config: `compaction: { enabled, pressureRatio, canary, maxSummaryPasses, keepRecentItems }`.
