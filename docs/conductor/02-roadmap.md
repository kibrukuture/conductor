# Conductor roadmap

What exists, what is weak, and what to build next. Ordered by value.

## How sessions work today

- Conductor never creates a session on its own. `Conductor` requires an attached
  session, and every step is sent to that session's `runtime_session_id`.
  `T3CodeAdapter.sendPrompt` launches a thread only when the session id is empty,
  which the Conductor path never passes.
- A new T3 turn shows a new "worked for" counter because that counter is per
  **run**, not per session. The thread, its context and its id stay the same.
- One Conductor can drive many sessions in many workspaces. The scheduler picks
  ready steps across plans; the lease table keeps one owner per session. Covered
  by `test/multi-session.test.ts`.

## Improvements, in order

All ten below are implemented, plus the depth phase and the final phase
(planning turns, task-to-plan, Slack approvals, cost accounting, context
pressure, multi-runtime routing, 24/7 hardening, write-back and OTel traces).
The list is kept as the rationale, not as a to-do.

1. **Session re-materialization.** If a runtime session is deleted or unreachable,
   open a replacement and continue with the plan document. Today the plan blocks
   after the attempts are spent. Must be opt-in and must never replace a live
   session.
2. **Push integrations.** Linear, Sentry, Slack, Notion and GitHub are polled.
   Add a local webhook receiver (127.0.0.1, token auth) that normalizes into the
   same event pipeline. This is what makes "react to events" true rather than
   "check every few minutes".
3. **Planner step.** Turn a goal into a DAG instead of requiring hand-written
   steps: the agent writes a proposed plan file, Conductor validates it (DAG,
   acceptance required) and imports it as a draft for approval.
4. **Deliberate mode.** A per-plan or per-step option that asks the agent to
   write its approach before editing. The prompt stays a delta; only the
   instruction changes. Use it when quality matters more than speed.
5. **Approval routing.** The approval broker models CLI, Slack, T3 and MCP, but
   only CLI, MCP and HTTP are wired. Add Slack DM and T3 thread delivery.
6. **24/7 supervision.** `deploy/` has launchd and systemd units. Still needed:
   log rotation and retention, a disk-space guard, and a soak test.
7. **Metrics export.** Structured logs exist. Add an exporter (PostHog or OTLP)
   for runs, failures, retries, tokens, minutes, queue depth and blocked steps.
8. **OpenCode stream cursor.** Persist the SSE cursor so a restart resumes the
   event stream without gaps.
9. **Cost accounting.** Token usage is stored per run; turn it into per-plan and
   per-day cost in `budget_ledger`.
10. **Multi-runtime routing.** Allow a workspace to declare more than one runtime
    and route steps by capability.

## Depth phase (built)

These make the work deeper rather than faster. They ran as a second Conductor
plan in the same chat: 5 steps, 263.9 seconds, 219 tests at the end.

1. **Acceptance linter.** Flag weak criteria: a step whose only check is a grep,
   a step with no command, or a plan whose final step does not re-run the whole
   suite. Warnings by default, an error with `policy.requireStrongAcceptance`.
2. **Plan-level final gate.** A `final_check_json` on the plan, run when every
   step is done. If it fails, the plan goes to `blocked` instead of `done`.
3. **Planning step.** A first-class `approach` step type: the agent writes its
   approach into the plan document, and the plan waits for approval before any
   code step is dispatched.
4. **Per-step model routing.** Steps can name a model. OpenCode switches with
   `POST /api/session/{id}/model`; T3 needs one thread per model, so the adapter
   reports whether it can switch and the scheduler falls back to the session
   model when it cannot.
5. **Deliberate by default.** `prompt.profile` defaults to `deliberate` for plans
   that contain code-changing steps and stays `concise` otherwise.

## Known limits

- Single-host SQLite. Leases make a second daemon safe, not fast.
- Acceptance checks outcomes, not intent: a passing test does not prove the
  design is good.
- The T3 MCP interface can answer questions but cannot approve permission
  requests; the thread's runtime mode governs that.
- The classifier is a heuristic, mitigated by explicit approval.
