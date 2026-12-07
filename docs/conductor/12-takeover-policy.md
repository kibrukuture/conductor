# Takeover policy: when Conductor acts

Researched design, not yet implemented. Sources are referenced at the bottom.

## The problem

An orchestrator sharing a chat with a human must decide, every few seconds:
wait, queue, steer, preempt or ask. Doing it with a fixed timer is wrong in
both directions: too eager interrupts the human, too lazy wastes hours. Doing
it with an LLM call is slow and expensive.

## The decision is a cheap controller, not an LLM

Evidence: "Do Proactive Agents Need an LLM to Decide When to Act?" (arXiv
2605.30152) shows a small structured controller beats an LLM trigger by 4 to 7
times in speed and improves the downstream agent by 16.7 F1 on average. That is
the same principle as Conductor's rule-based classifier.

## Priority ladder (highest first)

1. The user's turn. Never preempt, never steer.
2. The user's answer to an approval or question.
3. A critical external event (production error, security).
4. The active plan step.
5. Planning and repair.
6. Maintenance (prune, consolidate, optimize).

## Inputs

Thread state (busy, idle, failed), time since the last user message, a queued
user message, active run age and stall state, step criticality (irreversible
action, dependents, lease held), external event severity and count, pending
approvals owned by the user, deadline and budget pressure, recent failure rate,
queue depth, and whether a compaction canary is outstanding.

## Actions

`wait`, `steer` (correct our own step), `preempt` (interrupt our own step),
`ask` (raise an approval), `handover` (new thread with the checkpoint).

Queueing is deliberately NOT an action: a queued step behind a failed turn
builds bugs on bugs. The next step starts only when the previous one is
verified.

## Score

`urgency - interruptionCost`, act when the score clears a threshold, with
hysteresis (a cooldown after preemption).

- urgency = severity + dependentsBlocked + deadlinePressure + staleness
- interruptionCost = userJustSpoke + unansweredUserQuestion + stepNearlyDone +
  warmCache

## Safety rules

- Never steer or preempt a user's turn.
- Re-check facts before an irreversible action; approvals are ranges with expiry
  (optimistic offline lock).
- Version the rules: a running plan keeps the policy version it started with.
- Untrusted text (files, tool output) can only lower authority, never raise it.
- After a handover or compaction, verify with the canary before trusting state.

## Test matrix

- user just typed -> wait
- idle with a ready step -> dispatch
- busy with a non-critical step and a critical external event -> preempt by score
- approval pending owned by the user -> wait
- step holds a lease another session needs -> preempt
- two preemptions in a row -> cooldown
- a user turn is never steered (negative test)

## Sources

- arXiv 2605.30152, Do Proactive Agents Need an LLM to Decide When to Act?
- Horvitz, Principles of Mixed-Initiative User Interfaces (interruption cost).
- Fowler/Prakash, Long-horizon agents and durable execution, Nov 2026.
- Augment/Vida handoff guides (escalation triggers).
- Orca issue 22887 and Claude Code discussion (queue vs steer).
