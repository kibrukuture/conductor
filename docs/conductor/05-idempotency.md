# Idempotency at every external boundary

Every place Conductor talks to the outside world, and the key that makes a
retry safe. The rule: a duplicate delivery must produce the same state, never a
second effect.

| Boundary                    | Direction | Key                                                      | Enforced by                                                         |
| --------------------------- | --------- | -------------------------------------------------------- | ------------------------------------------------------------------- |
| Runtime prompt              | out       | run id (`idempotencyKey`)                                | `runs(step_id, attempt)` is unique; the adapter forwards the key    |
| Thread launch               | out       | `clientRequestId` = run id                               | T3 dedupes a repeated launch request                                |
| Webhook ingest              | in        | `source:sourceEventId`                                   | `events(dedupe_key)` and `events(source, source_event_id)` unique   |
| Integration item to task    | in        | `integration:item:updatedAt`                             | `tasks(dedupe_key)` and `tasks(source, source_id)` unique           |
| Notification send           | out       | `approval:<id>` outbox dedupe                            | `outbox(dedupe_key)` unique, claimed once                           |
| Write-back to Linear/GitHub | out       | `writeback:<planId>` outbox dedupe plus a comment marker | unique outbox key, marker `<!-- conductor:<key> -->` in the comment |
| Planning request            | out       | request id as the prompt key                             | `planning_requests(id)` and the turn handler                        |
| Approval decision           | in        | conditional update `WHERE status = 'pending'`            | first answer wins, losers get a conflict                            |
| Lease ownership             | internal  | partial unique index on the session                      | `leases(session_id) WHERE released_at IS NULL`                      |
| Integration cursor          | internal  | cursor value per integration                             | `integration_cursors(integration)` unique                           |
| Rematerialized session      | internal  | replaced only when the runtime says not_found            | audit entry, never for a live session                               |

## Rules

- Side effects go through the outbox, and the outbox row is marked done only
  after the effect commits.
- External APIs that cannot dedupe (a GitHub comment) get a marker so a human or
  a later check can detect a duplicate.
- An event is processed at most once by dedupe key, and replaying it produces
  the same state.
- If a new boundary has no key, add one before shipping it.
