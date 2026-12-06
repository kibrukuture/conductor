# Compaction engineering: strict plan

Implements docs/conductor/09-compaction-research.md. The rule: project
mechanically, prune tool output, keep the original recoverable, summarize only
residual prose, verify with a canary, and measure everything.

## Design

### The projection

`projectSession(sessionId, options)` returns `{ items, dropped, retained,
toolResultsCleared, tokensBefore, tokensAfter, pass }`:

1. **Never destroy.** The original items stay in the database. The projection is
   what would be sent to the model.
2. **Keep the anchors.** The first user item (the task) and the last
   `keepRecentItems` items stay verbatim. This respects the position effects
   (early instruction and recent state both matter).
3. **Clear tool results.** A tool result longer than `toolResultMaxChars` becomes
   one line: the tool name, exit status, and a pointer to its artifact. A tool
   call without a result is never cleared.
4. **Extract exact facts.** Ids, file paths, commands, error strings, version
   numbers and decisions, pulled with patterns from the items and from the plan
   document. They are placed in a `Facts` block verbatim, never paraphrased.
5. **Cap prose.** Remaining prose is truncated per item and in total, with
   explicit markers.
6. **Anti-drift.** A projection of a projection increments `pass`; past
   `maxSummaryPasses` the prose is dropped entirely and only facts and recent
   items remain, and the dropped facts are promoted to memory.

### The canary

`buildCanary(planId)` asks for four facts in a fixed format: the goal, the
current step key, its acceptance command, and the next action. `checkCanary(reply,
expected)` compares them to the database, tolerating formatting but not wrong
values. A canary that fails re-injects the handoff. A canary that always passes
(even for a wrong reply) is a bug, so there is a negative control in the tests.

### The trigger

In tick, for each attached session with an active plan:

- Read `contextUsage`. If ratio >= `pressureRatio` and no run is active for the
  session and the step is at a boundary (ready, repairing, or just verified),
  compact.
- Never compact while a run is running or a tool call is open.
- Record the projection as an artifact and an audit entry, and set a flag so the
  next prompt carries the handoff.
- If the runtime supports its own `/compact`, invoke it after the projection, not
  instead of it.

### Config

`compaction: { enabled: false, pressureRatio: 0.8, keepRecentItems: 12,
toolResultMaxChars: 600, proseTokens: 400, maxSummaryPasses: 2, canary: true }`.

## Edge cases the implementation must handle (each with a test)

- an empty tape, and a tape with one item
- a tape with exactly `keepRecentItems` items
- a single item larger than the whole budget
- a tool result with invalid UTF-8 or control characters
- unicode, emoji and right-to-left text
- secrets in a payload: the projection must be redacted before it is stored
- duplicate items
- an unmatched tool call (never cleared)
- an already-projected tape (pass increments, no infinite loop)
- a canary reply that is plausible but wrong (must fail)
- a canary reply with different formatting but correct facts (must pass)
- a compaction request while a run is active (refused)
- a compaction when the thread no longer exists (handover path)
- retention: facts dropped by retention are no longer recoverable and the
  projection must not claim they are
- two workspaces with the same session id (isolation)
- a plan with no acceptance command (canary says "none")

## The benchmark: at least 100 cases

`bench/compaction.ts`, deterministic, run with `bun run bench/compaction.ts`.

Matrix, one case per combination:

- Tape size (items): 10, 100, 1,000, 5,000
- Content mix: prose-heavy, tool-heavy, code, error logs, mixed
- Needles: 5, 20, 100 structured facts (paths, ids, error strings, commands)
  placed at the start, middle and end
- Options: keepRecent 4 and 12, toolResultMaxChars 200 and 600, passes 1 and 2

That is 4 x 5 x 3 x 2 x 2 x 2 = 960 combinations; sample at least 120 of them.
Every case records:

- **mechanical retention**: fraction of needles present verbatim after the
  projection. Required: 100%.
- **tool-result reduction**: fraction of tool-result bytes removed. Required:
  at least 50% on tool-heavy tapes.
- **total token reduction**: reported.
- **recoverability**: every dropped needle is found again with `search`.
  Required: 100%.
- **canary**: the projected handoff still answers the four facts. Required:
  pass.

The bench prints a table and exits non-zero if any required threshold fails.
`test/compaction.test.ts` runs a small deterministic subset so the suite covers
the logic without running the whole matrix.
