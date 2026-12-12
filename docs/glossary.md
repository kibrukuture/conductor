# Glossary

One concept per entry. A name is the set of distinguishing facts, so each entry records what
the concept is, what witnesses it in code, and which neighbour it is **not**.

The schema is the authority for persistence. A type is the authority for shape. Where the two
disagree, the type and the migration are both wrong until one changes.

## Workspace

The filesystem root a session works in, plus its policy snapshot. One database can track many.

- Witness: `workspaces` table, `WorkspaceRow`, `registerWorkspace`.
- Not: a repository checkout inside the workspace, or a session.

## Policy (configuration)

The process-wide behaviour switches in `conductor.json`: permission mode, visual
evidence, design review and escalation.

- Witness: `ConductorConfig.policy`, `DEFAULT_CONFIG.policy`.
- Not: the `policies` table. Configuration is deployment-wide; a policy row is workspace data.

## Workspace policy rule

A named, enableable rule set stored against one workspace. Its shape lives in `rules_json`, so
the row is data rather than a typed engine switch.

- Witness: `policies` table, `upsertPolicy`, `listPolicies`.
- Not: `config.policy`, which the process reads at startup.

## Session

A runtime conversation bound to one workspace and one runtime adapter. Conductor sends prompts
into it and reads events from it.

- Witness: `sessions` table, `SessionRow`, `runtime_session_id`.
- Not: a lease, which is the exclusive right to drive the session; not a run, which is one turn.

## Classification

The classifier's judgement about an incoming request: ephemeral, ask, propose, attached,
declined, promoted, detached, disabled.

- Witness: `classification_decision` column, `Classification`.
- Not: an approval. Classification proposes; a human or policy approves.

## Lease

An expiring, exclusive claim on a session held by one engine process. The partial unique index
allows at most one unreleased lease per session.

- Witness: `leases` table, `LeaseRow`, `acquireLease`.
- Not: a budget or an approval. It prevents two drivers; it grants no permission.

## Plan

A versioned DAG of steps that pursues one goal in one session. A plan is a draft until it is
submitted and approved.

- Witness: `plans`, `plan_versions`, `PlanRow`.
- Not: a campaign (a sequence of plans) or a proposal (the pre-plan text).

## Plan version

An immutable snapshot of a plan's step list and metadata. Editing a draft or awaiting plan
appends a version; the steps carry the version they belong to.

- Witness: `plan_versions`, `steps.plan_version`.
- Not: the plan's current `version` counter alone; the counter names the latest snapshot.

## Edge

A typed dependency between two plans: `depends_on`, `same_surface` or `supersedes`. The edge
key is from, to and kind; a duplicate is a no-op.

- Witness: `plan_edges`, `PlanEdge`, `PlanEdgeKind`.
- Not: a step's `depends_on_json` (the intra-plan DAG) or a campaign plan order.

## Plan graph

The DAG of plan edges for one campaign. The rows live in `plan_edges`; the library validates the graph in memory.

- Witness: `plan_edges`, `PlanEdge`, `graph-store.ts`.
- Not: a campaign (the sequence of plans) or a plan (one node).

## Cycle

A path in the plan graph that returns to its start. A cycle is refused with its node set.

- Witness: `validateGraph`, `PlanGraphProblem`.
- Not: a retry loop, which is a run concern.

## Claim

A reservation on one surface held by one plan. The claim key is plan, surface and kind; a surface
has one active holder, and a conflict names that holder.

- Witness: `plan_claims`, `PlanClaim`, `reserveClaims`.
- Not: a worktree claim, which is a run lock.

## Surface

The paths, migration, capability or test helper a plan claims. Two plans may not share a surface
without a dependency edge.

- Witness: `plans.surfaces`, `plan_claims`, `PlanClaim`.
- Not: a branch or a worktree, which are isolation, not scope.

## Depth

The length of the longest dependency chain from a root to a plan. It is computed from the
`depends_on` edges and used to order the ready frontier after priority.

- Witness: `frontierInput`, `FrontierDraft.depth`.
- Not: a plan version or an attempt number.

## Ancestor

A plan reached by following `depends_on` from a draft. A blocked ancestor blocks its descendants;
an unrelated draft still admits.

- Witness: `frontierInput`, `hasBlockedAncestor`.
- Not: a parent plan from delegation.

## Finish gap

A plan that is `done` without a `plan.merged` truth event. It is not landed: it keeps its
claims and its successors wait.

- Witness: `frontierInput.finishGaps`.
- Not: a blocked plan, which is `blocked`, not `done`.

## Reservation

A claim held by a plan between reservation and release. A reservation on a surface blocks
another plan's admission until it is released.

- Witness: `plan_claims`, `ClaimReservation`, `reserveAdmissionClaims`.
- Not: a lease, which is session ownership.

## Wave

One admission attempt for a set of drafts. Admission is idempotent by plan and wave: a
replay of the same wave records no second activation and no second claim.

- Witness: `plan_admissions`, `hasAdmission`, `admitPlan`.
- Not: a run, which is one attempt at one step.

## Quota

The active-plan ceiling for a workspace. Until the seat quota exists, `advancePlanGraph`
reads `budgets.workspace.maxConcurrent`; the seat program replaces it with `maxActiveSeats`.

- Witness: `activePlanQuota`, `capacity` in `advancePlanGraph`.
- Not: the campaign plan budget, which caps admissions rather than concurrency.

## Deferral

A draft the driver did not admit this tick, with the reason. A deferral is not a failure of
the plan: a gate refusal or a claim conflict leaves the draft a draft for the next tick.

- Witness: `AdmissionDeferral`, `advancePlanGraph`.
- Not: a blocked plan, which is a durable state.

## Seat

One session, one lease, one worktree and one plan. A seat exists only between
admission and release; `ux_seats_active_plan` and `ux_seats_active_worktree` make
the one-plan and one-writer rules database facts.

- Witness: `seats`, `Seat`, `createSeat`, `bindSeatToPlan`.
- Not: a plan, which outlives its seat.

## Cohort

A label on a plan bound by one objective. A cohort has its own quota, so a large
cohort cannot starve a small one.

- Witness: `plans.cohort`, `seats.cohort`, `conflictingActivePlans`.
- Not: a campaign, which owns the planner and the budget.

## Subject

The stable name a fact is about. Versions are per author and subject, and a new
version supersedes the previous one.

- Witness: `facts.subject`, `latestFact`, `publishFact`.
- Not: a plan, which is a unit of work.

## Frontier

The drafts whose dependencies are merged and whose surfaces are free, in a
deterministic order. The briefing reads the same frontier for settled work.

- Witness: `frontierInput`, `readyDrafts`, `briefingInput`.
- Not: the whole graph, which includes blocked and unready drafts.

## Step

The unit of work in a plan: one key, one description, one acceptance list, and a dependency
set. A step owns at most one live run at a time.

- Witness: `steps`, `StepRow`, `StepInput`.
- Not: an external task. A task arrives from an integration and becomes a plan; a step is
  already inside one.

## Acceptance criterion

One check that decides whether a step's work is done. It is a command, a file, an artifact, or
a judge rubric.

- Witness: `acceptance_json`, `AcceptanceCriterion`, `runAcceptance`.
- Not: a verifier verdict. Criteria are mechanical; a verdict is an independent review.

## Run

One dispatch of a step into a session. A run is `queued`, `running`, `succeeded`, `failed`,
`uncertain`, or `cancelled`.

- Witness: `runs`, `RunRow`, `beginStepAttempt`.
- Not: an attempt row. `runs.attempt` is the step attempt number; `attempts.number` is the
  prompt send inside that run.

## Attempt

One recorded prompt send for a run, with its prompt hash and failure payload. Retrying a send
does not create a second run.

- Witness: `attempts`, `AttemptRow`, `appendAttempt`.
- Not: a step attempt. The step's `attempt_count` is what the retry budget counts.

## Verification

Running a step's acceptance criteria and applying the result. Verification either completes the
step, spawns the independent verifier, or repairs it.

- Witness: `verifyStep`, `completeVerification`, `verifying` step status.
- Not: the verifier child plan. Verification is the mechanical check; the verifier is a review.

## Verifier

An independent child plan that reviews the parent step's work against a rubric and writes a
verdict file. It is spawned only after the mechanical criteria pass.

- Witness: `verifier_plan_id`, `spawnVerifier`, `verifier_json`.
- Not: acceptance criteria, and not a second builder.

## Verdict

The verifier's structured outcome: pass or fail, reasons, and design findings. The word is a
normalized synonym for "review result", never for an acceptance result.

- Witness: the `step_verdicts` table, `recordVerdict`. Conductor never reads a verdict from the project.
- Not: a criterion result. `CriterionResult` is one acceptance check.

## Final check

A plan-level gate that runs only after every step is done or cancelled. A plan with a pending
final check stays active. An outside failure (network, DNS, a registry or provider down, a full
disk) is waited out with capped backoff and never fails the plan. A failure in the work goes back
to the agent with no round limit: Conductor adds a `final-repair-N` step carrying the exact
failure, and the gate runs again once it is done. When the same failure returns unchanged, the
next repair climbs `REPAIR_LEVEL_ORDER`: repair, research (web and docs), stronger model, new
approach, then the order repeats.

- Witness: `final_check_json`, `final_check_status`, `runFinalGates`.
- Not: a step acceptance criterion, even though both use the same criterion shape.

## Repair

The state after a failed or rejected attempt that still has budget. A repairing step is
dispatchable again with failure context attached.

- Witness: `repairing` step status, `verifier_feedback`.
- Not: a blocked step. Repair means retry is possible; blocked means it is not.

## Block

A step that is not running and not being repaired. A step blocked because it used up its
attempts is stuck, not failed: escalation reopens it at the next repair level. A step the owner
blocks stays blocked until the owner says otherwise. A setup problem (unknown runtime, no
worktree support, a worktree that could not be made) never blocks a step: it stays ready with
the reason in `dispatch_blocked_json`, and dispatch tries again every tick. A plan Conductor
paused for its runtime is resumed by Conductor once the runtime is healthy
(`resumeRuntimePauses`); an owner pause is never resumed automatically.

- Witness: `blocked` step status, `blockStep`, `evaluatePlan`.
- Not: a paused plan. Blocking is about one step; pausing is about the whole plan.

## Escalation

The automatic, unlimited rescue of a stuck step. Each time a step uses up its attempts it is
reopened one level higher in `REPAIR_LEVEL_ORDER` (research, stronger model, new approach,
repair, then the order repeats) with fresh attempts and that level's orders in its prompt, and
the plan is reopened if it was blocked. There is no "the agent failed".

- Witness: `escalated_at`, `escalateBlockedSteps`, `policy.escalation`.
- Not: a retry. A retry stays in the same role and budget.

## Dispatch

Choosing a ready step, resolving its runtime and session, acquiring the lease, checking the
budget, composing the prompt, and starting a run.

- Witness: `dispatchReadySteps`, `dispatchStep`, `dispatch` span.
- Not: planning, which writes the steps; not verification, which closes them.

## Delegation

A step that expands into a child plan instead of sending a prompt. The child owns the work; the
parent waits.

- Witness: `delegate_json`, `child_plan_id`, `advanceDelegations`.
- Not: a verifier child. A verifier judges; a delegate builds.

## Campaign

A goal pursued across several plans until it is complete, the plan budget is spent, or the
deadline passes.

- Witness: `campaigns`, `CampaignRow`, `advanceCampaigns`.
- Not: a plan. One campaign owns many plans.

## Planning request

The prompt and record of one attempt to have the agent draft a plan. It is pending until the
reply is parsed into a draft or recorded as failed.

- Witness: `planning_requests`, `PlanningRequestRow`, `proposePlan`.
- Not: a plan. A failed request may never produce one.

## Proposal

The parsed fenced JSON the planner returns: title, goal, and steps. It becomes a draft plan only
after validation.

- Witness: `PlanProposal`, `parsePlanProposal`, `validateProposal`.
- Not: a plan row.

## Task

A work item imported from an integration (Notion, Linear, GitHub, a webhook) that Conductor may
turn into a planning request.

- Witness: `tasks`, `TaskRow`, `upsertTask`.
- Not: a step. Tasks come from outside; steps come from a plan.

## Template

A named starting step list that a caller can instantiate into a plan. Templates are data, not
plans.

- Witness: `PlanTemplate`, `instantiateTemplate`.
- Not: a plan version.

## Artifact

A file produced by work and tracked by path, byte count, sha256, and optionally a run. The
database stores the pointer and hash, never the bytes.

- Witness: `artifacts`, `ArtifactRow`, `recordArtifact`.
- Not: a screenshot specifically. A screenshot is one artifact with an image media type.

## Evidence

The visual proof attached to a UI step: a screenshot criterion, a baseline diff, and on failure
a before/after frame pair.

- Witness: `.conductor/evidence/<step>.png`, `ensureVisualEvidence`.
- Not: any artifact. Evidence is the artifact a policy requires.

## Baseline

The accepted reference render of a page. A regression is a render that differs from its
baseline beyond the allowed pixel ratio.

- Witness: `compareToBaseline`, baseline PNGs.
- Not: a snapshot at plan start. The project-start image is the plan's opening state.

## Diff

The pixelmatch result between an actual render and its baseline: differing pixels, ratio, and
an optional diff image.

- Witness: `DiffResult`, `diffPixels`, `ratio`.
- Not: a plan version diff. That is JSON of a step-list change.

## Failure frame

The screenshot pair captured around a failed step: the state before the step ran and the state
after it failed. A passing step leaves only the before frame.

- Witness: `runWithFailureFrames`, `FailureFrameResult`.
- Not: the baseline diff.

## Project-start snapshot

The single PNG of the surface before any step runs, stored beside the completion video.

- Witness: `captureProjectStart`, `project-start.png`.
- Not: a baseline; it is never compared against.

## Completion video

A 15 to 45 second H.264 MP4 assembled from an ordered frame sequence when a plan completes.

- Witness: `recordCompletionVideo`, ffprobe duration check.
- Not: a screen recording. Frames are deterministic renders.

## Approval

A durable, expiring request for a human or policy decision: plan approval, attachment,
permission reply, destructive action, step question.

- Witness: `approvals`, `ApprovalRow`, `requestApproval`.
- Not: a lease or a policy.

## Approval token

A one-time secret that authorizes a specific destructive action. Only its hash is stored.

- Witness: `token_hash`, `issueApprovalToken`, `requireDestructiveToken`.
- Not: an approval id. The id names the request; the token proves consent.

## Budget

A quota over tokens, minutes, attempts, and concurrency, scoped to a workspace, a plan, or a
day.

- Witness: `budgets`, `BudgetRow`, `checkBudget`.
- Not: a ledger. The budget holds limits and counters.

## Budget ledger

One immutable row of spend attributed to a run: tokens, minutes, and computed cost.

- Witness: `budget_ledger`, `recordBudgetLedger`.
- Not: the budget counters, which are aggregates.

## Event

A normalized runtime or integration occurrence: turn completed, run failed, permission asked,
task created, lease lost, kill switch.

- Witness: `events`, `EventRow`, `ingestEvent`.
- Not: an outbox row. An event is what happened; an outbox row is what still must be delivered.

## Outbox

A durable queue of side effects that must happen exactly once: notify an approval, write back a
task, publish an event.

- Witness: `outbox`, `OutboxRow`, `processOutbox`.
- Not: the event log.

## Integration cursor

The last source event an integration has acknowledged, so a restart resumes instead of
replaying.

- Witness: `integration_cursors`, `getIntegrationCursor`.
- Not: an event id. The cursor is a position in the source.

## Memory

A recalled fact attached to a workspace and optionally a plan, used to carry outcomes into
later plans.

- Witness: `memories`, `MemoryRow`, `remember`, `recall`.
- Not: the event log or the compaction checkpoint; memory is curated, those are raw.

## Search index

The FTS table that makes events, plans, steps, and memories searchable.

- Witness: `search_index`, `indexFor`, `searchIndex`.
- Not: an event store.

## Model

A `provider/model` reference, optionally with a variant, selected for a role: plan, execute, or
review.

- Witness: `ModelSpec`, `parseModelSpec`, `config.models.roles`.
- Not: a runtime. A runtime hosts models; a model is a choice inside it.

## Model health

The failure count and cooldown for one model, so a refusing model is skipped instead of retried
forever.

- Witness: `model_health`, `SqliteModelHealth`, `recordModelFailure`.
- Not: connection health, which belongs to a runtime.

## Compaction

Rewriting a session's observed context into a smaller projection while preserving the tape.
The original stored events are never destroyed.

- Witness: `projectSession`, `compactSession`, `session.compacted` audit.
- Not: deletion or retention. Compaction changes what is sent, not what is stored.

## Checkpoint

A rendered summary of plan state re-injected after a handoff or compaction.

- Witness: `buildCheckpoint`, `renderCheckpoint`.
- Not: a plan version.

## Canary

The re-injection check after compaction: the next prompt asks the agent to restate the goal,
current step, acceptance command, and next action. A wrong answer re-injects the handoff.

- Witness: `canary_pending_at`, `buildCanary`, `checkCanary`.
- Not: a test fixture.

## Pressure signal

One measured reason to compact: context fill, slowing turns, failures, connection resets,
repairs, a failed canary.

- Witness: `PressureSignals`, `pressureSignals`, `decideCompaction`.
- Not: a budget limit. Pressure is observed; a budget is configured.

## Kill switch

The workspace-level stop flag that halts dispatch without cancelling plans.

- Witness: `KILL` in the state folder, `CONDUCTOR_KILL`, `isKilled`.
- Not: pausing a plan or stopping a campaign.

## Runtime

The adapter that owns the conversation: the sandboxed OpenCode program, or the deterministic fake.

- Witness: `RuntimeAdapter`, `runtime` column, `config.runtime`.
- Not: a model or a session.

## Connection health

The probe state of a runtime: reachable, lost, backoff, and recovery. It gates dispatch.

- Witness: `ConnectionHealth`, `probeRuntimeHealth`.
- Not: model health.

## Worktree

A second checkout of the repository in Conductor's own folder, outside the
project (`worktreesDir`), at `<project>-<hash>/<plan>/<run>`, on
the run's own branch, so two runs never write the same files. The database
records which live run owns it.

- Witness: `runs.worktree_path`, `createRunWorktree`, `ux_runs_live_worktree`.
- Not: the workspace root. The workspace holds many runs; a worktree holds one.

## Guarded merge

Moving a run's commit onto the plan branch only after the worktree is clean, the
plan branch has not moved, and the merged tree passes the step's acceptance
criteria. The branch ref moves in one compare-and-swap `update-ref`.

- Witness: `mergeRunWorktree`, `MergeOutcome`, `update-ref`.
- Not: `git merge`. A plain merge can leave a conflicted or unverified tree on
  the branch.

## Dispatch gate

One named reason a ready step cannot start: kill switch, disk, plan or step
state, session, runtime, lease, budget, concurrency, an active run, a busy
thread, or runtime health. A refusal always carries a gate and a detail.

- Witness: `DispatchGate`, `explainDispatch`, `dispatch_blocked_json`.
- Not: a failed run. A gate stopped the run before it existed.

## Takeover

The controller that decides whether Conductor waits, dispatches, steers,
preempts, asks or hands over. The person's turn is the top of the ladder and
cannot be overridden by any score.

- Witness: `decideTakeover`, `TakeoverInput`, `scoreTakeover`.
- Not: a model call. The decision is deterministic and cheap.

## Interruption cost

The reason not to act: the user just spoke, owes an answer, the step is nearly
done, the prompt cache is warm, the queue is deep or budget pressure is high.
It is subtracted from urgency, so a busy thread is left alone unless the work
is worth the interruption.

- Witness: `scoreTakeover`, `interruptionCost`, `PREEMPT_THRESHOLD`.
- Not: urgency. Cost argues to wait; urgency argues to act.

## Research record

The cited answer to a fact the repository cannot provide: the question, the
triggers that forced the lookup, each source with its URL, title, excerpt and
hash, and the findings. A triggered step must save it as an artifact.

- Witness: `saveResearch`, `ResearchRecord`, `.conductor/research/<step>.json`.
- Not: a memory or a remembered version. A citation without an excerpt is
  refused.

## Secret scan

A check of the exact files a step would commit for credential shapes: private
keys, AWS/GitHub/Slack/OpenAI/Google tokens, and configured secrets. A finding
refuses the commit and names the rule and path, never the value.

- Witness: `scanSecrets`, `SecretFinding`, `commitStep`.
- Not: redaction. Redaction hides a value in a log; the scan stops it from
  entering history.

## Plan branch push

Publishing a commit to `conductor/...` on a remote, only when the suite passed,
the scan is clean, protected paths are approved and the update is a
fast-forward. Force and delete never run.

- Witness: `pushPlanBranch`, `PushOutcome`, `step.pushed`.
- Not: done. CI still has to pass on the pushed commit.

## Budget change

Raising or lowering a budget's caps, with the before and after recorded. It
requires a destructive approval token because it changes spend.

- Witness: `setBudgetLimits`, `budget.changed`, `conductor budget set`.
- Not: charging spend (`chargeBudget`); that moves the used counters.

## Truth

The record of what actually happened to a step, checked against git: the base and
result commit, the tree, the changed paths, the evidence hash, and whether the step
was allowed to change no code. Status alone is a claim; truth is the claim plus its
witness.

- Witness: `truth_events`, `runs.result_commit`, `runs.evidence_hash`, `steps.stale`.
- Not: an event. An event is emitted by the engine; a truth record is a claim about
  the repository that can be re-checked.

## Stale

A step that was done and whose recorded truth no longer holds: the commit was reverted,
left the branch, changed tree or paths, or a protected file moved after it. Stale is not
blocked; blocked means the work never succeeded, stale means it succeeded and the world
changed.

- Witness: `stale` step status, `reconcileTruth`, `step.stale` truth event.
- Not: a failed verification. The acceptance passed when it ran.

## Truth finding

One reason a done step failed re-proof: commit missing or unreachable, tree or path
mismatch, a revert, a changed protected file, or a failed acceptance replay.

- Witness: `TruthFinding`, `FindingReason`, `step.truth_drift_detected`.
- Not: a verdict. A verdict is a model's judgment; a finding is a mechanical fact.

## Evidence bundle

The captured proof of one acceptance run: each command's stdout, stderr and meta file,
their sha256 hashes, exit code, timeout, duration, tool versions, the redacted
environment, artifact hashes, and the manifest hash.

- Witness: `captureEvidence`, `EvidenceManifest`, `manifestHash`.
- Not: an artifact. An artifact is a produced file; a bundle is the record of the run
  that produced it.

## Step commit

One commit that closes one verified plan step, on the plan's branch, carrying the plan,
step, attempt, evidence hash and Change-Id trailers. History is the plan DAG.

- Witness: `commitMessage`, `planBranch`, `validateCommit`, `truth_events.commit_sha`.
- Not: a fixup. A fixup is folded into a step commit before history is read.

## Trailer

The trailing `Key: Value` block git parses from a commit message. Conductor requires
`Conductor-Plan`, `Conductor-Step`, `Conductor-Attempt`, `Conductor-Evidence` and
`Change-Id`, and rejects a commit missing any of them.

- Witness: `REQUIRED_TRAILERS`, `parseTrailers`, `validateCommit`.
- Not: a Change-Id. A Change-Id is one trailer among the required set.

## Audit entry

An append-only record of an action: actor, action name, entity type and id, optional before and
after JSON, and the time. It is how a change is explained after the fact.

- Witness: `audit_log`, `audit()`, `ix_audit_log_at`.
- Not: an event. An event came from a runtime or integration; an audit entry is what Conductor
  did, or refused to do.

## Migration

One ordered, append-only schema change recorded in `schema_migrations`. An applied migration is
never edited; the next change appends a new one.

- Witness: `MIGRATIONS`, `schema_migrations`, `migrate()`.
- Not: a plan step or a data migration. It changes the schema only.

## Synonyms the gate normalizes

| Word in code                    | Canonical concept      | Rule                                                                            |
| ------------------------------- | ---------------------- | ------------------------------------------------------------------------------- |
| verdict, review result, finding | verdict                | The verifier's outcome, never an acceptance result.                             |
| check, assertion, criterion     | acceptance criterion   | One mechanical check.                                                           |
| evidence, proof, shot           | artifact               | Use `artifact` for the row; `evidence` only for the policy-required visual set. |
| chat, thread, conversation      | session                | `session` is the stored identity; `thread` is a runtime word.                   |
| attempt                         | step attempt           | `runs.attempt`; never the `attempts` row, which is a prompt send.               |
| lock                            | lease                  | `lease` is the domain word.                                                     |
| quota, limit                    | budget                 | The configured allowance; `used_*` counters are its state.                      |
| summary, projection             | compaction             | The act and its stored artifact.                                                |
| snapshot                        | project-start snapshot | A baseline is different; it is compared against.                                |

## Schema map

| Table                                     | Concept                                                |
| ----------------------------------------- | ------------------------------------------------------ |
| `workspaces`                              | workspace root and its policy snapshot                 |
| `policies`                                | named, enableable workspace rule sets                  |
| `sessions`                                | session and classification                             |
| `leases`                                  | exclusive driver claim                                 |
| `plans`, `plan_versions`, `steps`         | plan, version, step                                    |
| `runs`, `attempts`                        | dispatch and prompt send                               |
| `approvals`                               | decision requests and tokens                           |
| `artifacts`                               | tracked files                                          |
| `budgets`, `budget_ledger`                | quota and spend                                        |
| `campaigns`, `planning_requests`, `tasks` | long goal, planner attempt, imported work              |
| `events`, `outbox`, `integration_cursors` | occurrence, delivery, resume point                     |
| `memories`, `search_index`                | recall and search                                      |
| `model_health`                            | per-model cooldown                                     |
| `audit_log`                               | who changed what                                       |
| `schema_migrations`                       | applied schema order                                   |
| `truth_events`                            | commit, tree, evidence and hash-chained truth per step |
| `sessions` (busy marker)                  | when the current thread turn became busy               |
| `runs` (worktree columns)                 | the worktree a live run owns and its base commit       |
| `runs` (truth columns)                    | per-run base/result commit, tree, paths and evidence   |
