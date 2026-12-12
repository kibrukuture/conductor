import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { RunRow, RunStatus } from "#src/capabilities/runs/domain/run.ts";
import { audit, evaluatePlan, transition } from "#src/engine/domain.ts";
import { decodeRunRow, decodeRunRows } from "#src/engine/row-decoders.ts";
import type { StepRow } from "#src/engine/rows.ts";
import { getStep } from "#src/engine/store.ts";
import { ConductorError, mustExist, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { tx } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";

const startStepAttemptRowSchema = z.object({ attempt: z.number().nullable() });

export function getRun(db: Database, id: string): RunRow | null {
  const raw = db.query("SELECT * FROM runs WHERE id = ?").get(id);
  return raw === null ? null : decodeRunRow(raw);
}

export function getLatestRunForStep(db: Database, stepId: string): RunRow | null {
  const raw = db.query("SELECT * FROM runs WHERE step_id = ? ORDER BY attempt DESC LIMIT 1").get(stepId);
  return raw === null ? null : decodeRunRow(raw);
}

export function getActiveRunForSession(db: Database, sessionId: string): RunRow | null {
  const raw = db
    .query(
      "SELECT * FROM runs WHERE session_id = ? AND status IN ('queued','running','uncertain') ORDER BY created_at DESC LIMIT 1",
    )
    .get(sessionId);
  return raw === null ? null : decodeRunRow(raw);
}

export function listRuns(db: Database, status?: RunStatus): RunRow[] {
  if (status) return decodeRunRows(db.query("SELECT * FROM runs WHERE status = ? ORDER BY created_at").all(status));
  return decodeRunRows(db.query("SELECT * FROM runs ORDER BY created_at").all());
}

export function startStepAttempt(
  db: Database,
  input: {
    stepId: string;
    sessionId: string;
    now: number;
    baseCommit?: string | null;
    baseKind?: "branch_merge_base" | "plan_base" | "workspace_head" | null;
  },
): RunRow {
  return tx(db, () => {
    const step = getStep(db, input.stepId);
    if (!step) throw new ConductorError("not_found", `step ${input.stepId}`);
    if (step.status !== "ready" && step.status !== "repairing") {
      throw new ConductorError("conflict", `step is ${step.status}`);
    }
    if (step.attempt_count >= step.max_attempts) {
      throw new ConductorError("conflict", "step has exhausted its attempts");
    }
    // The charged attempt is attempt_count. The run label is a monotonic
    // sequence, because a user interrupt hands the charged attempt back and
    // the next run must not reuse an existing (step, attempt) row.
    const lastRun = checkedRow(
      startStepAttemptRowSchema,
      db.query("SELECT MAX(attempt) AS attempt FROM runs WHERE step_id = ?").get(step.id),
    );
    const chargedAttempts = step.attempt_count + 1;
    const attempt = Math.max(chargedAttempts, (lastRun?.attempt ?? 0) + 1);
    const ok = transition(
      db,
      "steps",
      step.id,
      [step.status],
      "running",
      { attempt_count: chargedAttempts },
      input.now,
    );
    if (!ok) throw new ConductorError("conflict", "lost the step race");
    const runId = ulid();
    db.query(
      `INSERT INTO runs (id, step_id, session_id, attempt, status, base_commit, base_kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
    ).run(
      runId,
      step.id,
      input.sessionId,
      attempt,
      input.baseCommit ?? null,
      input.baseKind ?? null,
      input.now,
      input.now,
    );
    return mustExist(getRun(db, runId), "row");
  });
}

export function markRunRunning(db: Database, runId: string, now: number): RunRow {
  const ok = transition(db, "runs", runId, ["queued"], "running", { started_at: now }, now);
  if (!ok) throw new ConductorError("conflict", "run is not queued");
  const run = mustExist(getRun(db, runId), "row");
  // The thread is busy from the moment the turn starts. Dispatch decisions use
  // this to say "busy since" instead of waiting silently.
  db.query("UPDATE sessions SET thread_busy_since = ?, updated_at = ? WHERE id = ? AND thread_busy_since IS NULL").run(
    now,
    now,
    run.session_id,
  );
  return run;
}

export function finishRun(
  db: Database,
  runId: string,
  status: "succeeded" | "failed" | "uncertain" | "cancelled",
  options: {
    now: number;
    exitCode?: number | null;
    summary?: string | null;
    tokenUsage?: unknown;
    isRetryable?: boolean;
    failure?: unknown;
    /** A user interrupt or operator stop: the attempt is handed back. */
    restoreAttempt?: boolean;
  },
): { run: RunRow; step: StepRow } {
  return tx(db, () => {
    const run = getRun(db, runId);
    if (!run) throw new ConductorError("not_found", `run ${runId}`);
    if (run.status === status) return { run, step: mustExist(getStep(db, run.step_id), "row") };
    const from = status === "uncertain" ? ["queued", "running"] : ["queued", "running", "uncertain"];
    const ok = transition(
      db,
      "runs",
      runId,
      from,
      status,
      {
        ended_at: status === "uncertain" ? null : options.now,
        exit_code: options.exitCode ?? null,
        summary: options.summary ?? null,
        token_usage_json: options.tokenUsage === undefined ? null : toJson(options.tokenUsage),
      },
      options.now,
    );
    if (!ok) throw new ConductorError("conflict", `run is ${run.status}`);
    // A finished turn releases the thread; leaving the timestamp behind would
    // make an idle session look permanently busy.
    db.query("UPDATE sessions SET thread_busy_since = NULL, updated_at = ? WHERE id = ?").run(
      options.now,
      run.session_id,
    );
    const step = mustExist(getStep(db, run.step_id), "row");
    if (status === "succeeded") {
      transition(db, "steps", step.id, ["running"], "verifying", {}, options.now);
    } else if (status === "failed") {
      const isRetryable = options.isRetryable !== false;
      if (isRetryable && step.attempt_count < step.max_attempts) {
        transition(db, "steps", step.id, ["running"], "repairing", {}, options.now);
      } else {
        transition(db, "steps", step.id, ["running"], "blocked", {}, options.now);
      }
    } else if (status === "cancelled") {
      if (options.restoreAttempt === true) {
        // A user steer or an operator stop is not a failed attempt. Starting
        // the run charged one; give it back and return the step to ready. It
        // can never block at max attempts.
        transition(
          db,
          "steps",
          step.id,
          ["running"],
          "ready",
          { attempt_count: Math.max(0, step.attempt_count - 1) },
          options.now,
        );
      } else if (step.attempt_count < step.max_attempts) {
        // A stale or timed out run did consume the attempt it was given.
        transition(db, "steps", step.id, ["running"], "ready", {}, options.now);
      } else {
        transition(db, "steps", step.id, ["running"], "blocked", {}, options.now);
      }
    }
    // A step that just blocked must block its plan too, or the campaign never
    // plans a repair. The verification path does this; the run path must too.
    if (getStep(db, step.id)?.status === "blocked") evaluatePlan(db, step.plan_id, options.now);
    audit(
      db,
      options.now,
      "system",
      `run.${status}`,
      "run",
      runId,
      { status: run.status },
      { status, failure: options.failure },
    );
    return { run: mustExist(getRun(db, runId), "row"), step: mustExist(getStep(db, run.step_id), "row") };
  });
}

export function countRunningRuns(db: Database, planId?: string): number {
  if (planId) {
    const row = mustExist(
      checkedRow(
        countRowSchema,
        db
          .query(
            "SELECT COUNT(*) AS n FROM runs r JOIN steps s ON s.id = r.step_id WHERE r.status = 'running' AND s.plan_id = ?",
          )
          .get(planId),
      ),
      "row",
    );
    return row.n;
  }
  return mustExist(
    checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'").get()),
    "row",
  ).n;
}

export function countRunningRunsForWorkspace(db: Database, workspaceId: string): number {
  const row = mustExist(
    checkedRow(
      countRowSchema,
      db
        .query(
          `SELECT COUNT(*) AS n FROM runs r
       JOIN steps s ON s.id = r.step_id
       JOIN plans p ON p.id = s.plan_id
       JOIN sessions se ON se.id = p.session_id
       WHERE r.status = 'running' AND se.workspace_id = ?`,
        )
        .get(workspaceId),
    ),
    "row",
  );
  return row.n;
}

// Terminal transitions with the payload each caller already has, kept beside
// the generic finishRun so every run ends through the same guarded update.

export function finishRunSucceeded(db: Database, runId: string, payload: Record<string, unknown>, now: number): void {
  finishRun(db, runId, "succeeded", {
    now,
    summary: typeof payload["summary"] === "string" ? payload["summary"] : "turn completed",
    tokenUsage: payload["usage"],
  });
}

export function finishRunFailed(
  db: Database,
  runId: string,
  isRetryable: boolean,
  payload: Record<string, unknown>,
  now: number,
): void {
  finishRun(db, runId, "failed", {
    now,
    isRetryable,
    summary:
      typeof payload["error"] === "string"
        ? payload["error"]
        : typeof payload["summary"] === "string"
          ? payload["summary"]
          : "run failed",
    failure: payload,
  });
}

export function finishRunUncertain(db: Database, runId: string, now: number): void {
  finishRun(db, runId, "uncertain", { now });
}

export function finishRunCancelled(
  db: Database,
  runId: string,
  now: number,
  options: { restoreAttempt?: boolean } = {},
): void {
  finishRun(db, runId, "cancelled", { now, restoreAttempt: options.restoreAttempt === true });
}
