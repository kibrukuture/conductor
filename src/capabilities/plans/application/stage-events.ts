import type { Database } from "bun:sqlite";
import { z } from "zod";
import { row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { checkedRow, idRowSchema } from "#src/shared/schema.ts";

const finishStageRowSchema = z.object({ started_at: z.number() });

export type StageName = "final_check" | "pr" | "gate" | "merge" | "branch_delete" | "done";
export type StageStatus = "running" | "passed" | "failed" | "waiting" | "skipped";

export interface StartStageInput {
  readonly db: Database;
  readonly planId: string;
  readonly stage: StageName;
  readonly now: number;
  readonly stepId?: string | null;
  readonly runId?: string | null;
  readonly attempt?: number;
  readonly reason?: string | null;
  readonly detail?: unknown;
  readonly dedupeKey?: string | null;
}

export interface FinishStageInput {
  readonly db: Database;
  readonly id: string;
  readonly status: Exclude<StageStatus, "running">;
  readonly now: number;
  readonly reason?: string | null;
  readonly detail?: unknown;
}

/**
 * Starts one stage. A duplicate dedupe key returns the existing row, so a
 * retried tick never opens a second span for the same attempt.
 */
export function startStage(input: StartStageInput): string {
  if (input.dedupeKey) {
    const existing = checkedRow(
      idRowSchema,
      input.db.query("SELECT id FROM plan_stage_events WHERE dedupe_key = ?").get(input.dedupeKey),
    );
    if (existing) return existing.id;
  }
  const id = ulid(input.now);
  input.db
    .query(
      `INSERT INTO plan_stage_events (
         id, plan_id, step_id, run_id, stage, status, started_at, attempt,
         reason, detail_json, dedupe_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.planId,
      input.stepId ?? null,
      input.runId ?? null,
      input.stage,
      input.now,
      input.attempt ?? 0,
      input.reason ?? null,
      input.detail === undefined ? null : toJson(input.detail),
      input.dedupeKey ?? null,
      input.now,
      input.now,
    );
  return id;
}

/** Closes one stage and stores its duration. A retry opens a new row. */
export function finishStage(input: FinishStageInput): void {
  const existing = checkedRow(
    finishStageRowSchema,
    input.db.query("SELECT started_at FROM plan_stage_events WHERE id = ?").get(input.id),
  );
  if (!existing) return;
  const durationMs = Math.max(0, input.now - existing.started_at);
  input.db
    .query(
      `UPDATE plan_stage_events
       SET status = ?, ended_at = ?, duration_ms = ?, reason = ?, detail_json = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      input.status,
      input.now,
      durationMs,
      input.reason ?? null,
      input.detail === undefined ? null : toJson(input.detail),
      input.now,
      input.id,
    );
}

/** A stage that does not run at all still leaves a named row. */
export function skipStage(input: StartStageInput & { readonly reason: string }): void {
  const id = startStage(input);
  finishStage({ db: input.db, id, status: "skipped", now: input.now, reason: input.reason });
}
